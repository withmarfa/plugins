import { describe, expect, it } from "vitest";
import { contentQueueKey } from "../src/content.js";
import { shelves } from "./books/shelves.js";
import { highlightType, library, type Library } from "./returned-library.js";
import { readerOn } from "./support.js";

const linkOf = (id: number) => `primary:highlight:${String(id)}`;

/** Puts Marfa's clock at this machine's, so a change at Readwise after an edit is the later one. */
function together({ marfa }: Pick<Library, "marfa">): void {
  marfa.advance(Date.now() - Date.parse("2026-09-25T00:00:00.000Z"));
}
/** A time after the last edit in Marfa, whose clock moves on with each write. */
const later = ({ marfa }: Pick<Library, "marfa">) =>
  new Date(
    Math.max(...marfa.rows.map((row) => Date.parse(row.updated_at))) + 1_000,
  ).toISOString();

function theirs(run: Library, id: number, note: string): void {
  const one = run.live(id);
  if (one === undefined) throw new Error(`no highlight ${String(id)}`);
  Object.assign(one, { note, updated_at: later(run) });
}

const noteOf = (run: Library, id: number) => run.row(id).properties["note"];
const conditions = ({ marfa }: Pick<Library, "marfa">) => ({
  ...marfa.problems.get("readwise"),
});
/** The rows asked for by ID since `from`, and what was written. */
const askedFor = ({ vendor }: Library, from: number) =>
  vendor.requests
    .slice(from)
    .flatMap((line) => /^GET \/v2\/highlights\/(\d+)\/$/.exec(line)?.[1] ?? [])
    .map(Number);

/** An export of `pages` pages, read to its page limit once. */
async function begun(shape: Parameters<typeof library>[0] = {}, pages = 51) {
  const each = shape.each ?? 1;
  const run = await library({
    sources: pages,
    each,
    pageSize: each,
    ...shape,
  });
  together(run);
  await run.once();
  expect(run.progress()?.["walk"]).toBeDefined();
  return run;
}

describe("an export of more pages than a run reads", () => {
  it("keeps Readwise's later note on a page that an earlier run read", async () => {
    const run = await begun();
    run.marfa.edit(run.row(1_000).id, { note: "Mine" });
    theirs(run, 1_000, "Theirs");
    await run.once();
    expect(run.progress()?.["walk"]).toBeUndefined();
    expect(run.vendor.writes).toEqual([]);
    expect(noteOf(run, 1_000)).toBe("Theirs");
  });

  it("sends an edit of a highlight and of a source that Readwise left alone in the same run", async () => {
    const run = await begun();
    run.marfa.edit(run.row(1_000).id, { note: "Mine" });
    run.marfa.edit(run.marfa.row("primary:source:101").id, { title: "Mine" });
    await run.once();
    expect(run.live(1_000)?.note).toBe("Mine");
    expect(run.vendor.sources[1]?.title).toBe("Mine");
  });

  it("keeps Readwise's later note on a page after the one a run stopped at", async () => {
    const run = await begun({}, 101);
    await run.walk();
    run.nextDay();
    run.marfa.edit(run.row(1_100).id, { note: "Mine" });
    theirs(run, 1_100, "Theirs");
    await run.once();
    expect(run.progress()?.["walk"]).toBeDefined();
    expect(run.vendor.writes).toEqual([]);
    expect(noteOf(run, 1_100)).toBe("Theirs");
  });

  it("leaves a source that waits for its retry waiting, though it reads it by ID", async () => {
    const run = await begun();
    const { marfa, vendor } = run;
    await run.walk();
    run.nextDay();
    await run.once();
    expect(run.progress()?.["walk"]).toBeDefined();
    // Two rows claim the source on the last page until it is asked for by ID.
    marfa.insert(
      "other",
      { title: "Another", canonical_key: "primary:source:150" },
      "readwise.source",
    );
    marfa.beforeAnswer = () => {
      if (vendor.requests.some((line) => line.includes("ids=150"))) {
        marfa.beforeAnswer = undefined;
        marfa.purge("other");
        marfa.tombstones.clear();
      }
      return Promise.resolve();
    };
    marfa.edit(marfa.row("primary:source:150").id, { title: "Mine" });
    vendor.requests.splice(0);
    await run.once();
    expect(vendor.requests.some((line) => line.includes("ids=150"))).toBe(true);
    expect(vendor.sources.at(-1)?.title).toBe("Mine");
    expect(run.progress()?.["pendingSources"]).toEqual([150]);
  });

  it("waits, and says so, where Readwise no longer has the highlight", async () => {
    const run = await begun();
    run.marfa.edit(run.row(1_000).id, { note: "Mine" });
    run.vendor.fail("missing", /\/v2\/highlights\/1000\/$/);
    await run.once();
    expect(run.vendor.writes).toEqual([]);
    expect(conditions(run)).toHaveProperty(`readwise:missing:${linkOf(1_000)}`);
  });

  it("waits, and says so, where Readwise deleted the source or the highlight", async () => {
    const run = await begun({}, 101);
    await run.walk();
    run.nextDay();
    await run.once();
    const source = run.marfa.row("primary:source:100");
    run.marfa.edit(source.id, { title: "Mine" });
    run.marfa.edit(run.row(1_001).id, { note: "Mine" });
    const [first, second] = run.vendor.sources;
    Object.assign(first ?? {}, { is_deleted: true });
    Object.assign(second?.highlights[0] ?? {}, { is_deleted: true });
    await run.once();
    expect(run.vendor.writes).toEqual([]);
    expect(conditions(run)).toMatchObject({
      "readwise:missing:primary:source:100": expect.stringContaining(
        "no longer has this source",
      ) as string,
      [`readwise:missing:${linkOf(1_001)}`]: expect.any(String) as string,
    });
  });

  it("goes on past a highlight that Readwise fails to answer for, and starts after it next", async () => {
    const run = await begun({}, 151);
    for (const id of [1_000, 1_001, 1_002])
      run.marfa.edit(run.row(id).id, { note: "Mine" });
    for (let times = 0; times < 2; times++)
      run.vendor.fail("down", /\/v2\/highlights\/1000\/$/);
    await run.once();
    expect(run.vendor.writes).toEqual([]);
    expect(conditions(run)).toHaveProperty("readwise:unsent-export");
    await run.once();
    expect([1_000, 1_001, 1_002].map((id) => run.live(id)?.note)).toEqual([
      undefined,
      "Mine",
      "Mine",
    ]);
  });

  it("ends the run where Readwise refuses the token", async () => {
    const run = await begun();
    run.marfa.edit(run.row(1_000).id, { note: "Mine" });
    run.vendor.fail("unauthorized", /\/v2\/highlights\/1000\/$/);
    await expect(run.once()).rejects.toThrow("exit");
    expect(run.vendor.writes).toEqual([]);
  });

  it("asks for a hundred rows a run in turn, though the first are always refused", async () => {
    const run = await begun(
      {
        each: 10,
        settings: { readwise_returned_highlights: "Take the source's copy" },
      },
      151,
    );
    const ids = Array.from({ length: 120 }, (_, at) => 1_000 + at);
    for (const id of ids) run.marfa.edit(run.row(id).id, { note: "Mine" });
    for (let times = 0; times < 200; times++)
      run.vendor.fail("missing", /\/v2\/highlights\/10\d\d\/$/);
    let from = run.vendor.requests.length;
    await run.once();
    expect(askedFor(run, from)).toEqual(ids.slice(0, 100));
    expect(run.vendor.writes).toEqual([]);
    from = run.vendor.requests.length;
    await run.once();
    expect(askedFor(run, from).slice(0, 20)).toEqual(ids.slice(100));
    expect(ids.map((id) => run.live(id)?.note)).toEqual(
      ids.map((id) => (id < 1_100 ? undefined : "Mine")),
    );
  });
});

describe("a read of what changed in the export", () => {
  const before = "2026-09-01T09:00:00Z";
  async function settled() {
    const run = await library({ incremental: true });
    together(run);
    await run.once();
    const { id } = run.marfa.row("primary:source:101");
    run.marfa.edit(id, { title: "Mine" });
    const [, source] = run.vendor.sources;
    expect(source?.updated_at).toBe(before);
    const from = run.vendor.requests.length;
    const byId = () =>
      run.vendor.requests.slice(from).filter((line) => line.includes("ids="));
    return { ...run, id, source, byId };
  }

  it("says that an edit of a title replaces one Readwise later changed, though it lists no source for its title", async () => {
    const run = await settled();
    Object.assign(run.source ?? {}, { title: "Theirs" });
    await run.once();
    expect(run.byId()[0]).toContain("ids=101");
    expect(conditions(run)).toHaveProperty(`conflict-kept:${run.id}`);
    expect(run.source?.title).toBe("Mine");
  });

  it("asks once for each source edited, and for no highlight", async () => {
    const run = await settled();
    run.marfa.edit(run.row(1_000).id, { note: "Mine" });
    await run.once();
    expect(run.byId()).toHaveLength(1);
    expect(run.source?.title).toBe("Mine");
    expect(run.live(1_000)?.note).toBe("Mine");
    expect(conditions(run)).toEqual({});
  });
});

describe("a complete read of the export", () => {
  it("asks for no row by ID for an edit it sends", async () => {
    const run = await library();
    together(run);
    await run.once();
    run.marfa.edit(run.row(1_000).id, { note: "Mine" });
    const from = run.vendor.requests.length;
    await run.once();
    const lines = run.vendor.requests.slice(from);
    const written = lines.findIndex((line) => !line.startsWith("GET"));
    // One read of the export, then what the write itself reads first.
    expect(
      lines.slice(0, written).map((line) => line.replace(/\?.*/, "")),
    ).toEqual(["GET /v2/export/", "GET /v2/highlights/1000/"]);
    expect(run.live(1_000)?.note).toBe("Mine");
  });

  it("holds an edit of a source that it could not settle", async () => {
    const run = await library();
    together(run);
    await run.once();
    run.marfa.edit(run.marfa.row("primary:source:100").id, { title: "Mine" });
    run.marfa.insert(
      "other",
      { title: "Another", canonical_key: "primary:source:100" },
      "readwise.source",
    );
    run.nextDay();
    await run.once();
    expect(run.progress()?.["pendingSources"]).toEqual([100]);
    expect(run.vendor.writes).toEqual([]);
  });
});

/** Reader with more highlights of one document than a run lists. */
async function manyInReader(count = 1_550) {
  const run = await library({ settings: readerOn, sources: 1, each: 1 });
  together(run);
  for (let at = 0; at < count; at++)
    run.vendor.documents.set(`many-${String(at)}`, {
      id: `many-${String(at)}`,
      category: "highlight",
      parent_id: "doc-1",
      content: `Passage ${String(at)}`,
      notes: "First",
    });
  await run.once();
  return run;
}
const inReader = (run: Library, id: string) => {
  const document = run.vendor.documents.get(id);
  if (document === undefined) throw new Error(`no document ${id}`);
  return document;
};
const readerRow = ({ rows }: Library, id: string) => {
  const link = `primary:reader-highlight:${id}`;
  const row = rows(highlightType).find(
    ({ properties }) => properties["canonical_key"] === link,
  );
  if (row === undefined) throw new Error(`no row ${link}`);
  return row;
};

describe("a Reader listing of more pages than a run reads", () => {
  it("keeps Reader's later note, sends an edit Reader left alone, and one the export carries", async () => {
    const run = await manyInReader();
    expect(conditions(run)).toHaveProperty("readwise:reader-unfinished");
    run.marfa.edit(readerRow(run, "many-0").id, { note: "Mine" });
    run.marfa.edit(readerRow(run, "many-1").id, { note: "Mine" });
    run.marfa.edit(run.row(1_000).id, { note: "In the export" });
    Object.assign(inReader(run, "many-0"), {
      notes: "Theirs",
      updated_at: later(run),
    });
    await run.once();
    expect(conditions(run)).not.toHaveProperty("readwise:reader-unfinished");
    expect(readerRow(run, "many-0").properties["note"]).toBe("Theirs");
    expect(inReader(run, "many-0").notes).toBe("Theirs");
    expect(inReader(run, "many-1").notes).toBe("Mine");
    expect(run.live(1_000)?.note).toBe("In the export");
  });

  it("still brings Reader's later note while the queue of its content is full", async () => {
    const run = await library({ settings: readerOn, sources: 1, each: 1 });
    together(run);
    run.vendor.documents.set("only-here", {
      id: "only-here",
      category: "highlight",
      parent_id: "doc-1",
      content: "A passage the export does not have",
      notes: "First",
    });
    await run.once();
    await run.once();
    const state = run.marfa.connectorState?.["state"] as Record<
      string,
      unknown
    >;
    expect(state).toHaveProperty(contentQueueKey);
    state[contentQueueKey] = Array.from({ length: 128 }, (_, at) => ({
      id: `queued-${String(at)}`,
      canonical: `primary:reader-document:queued-${String(at)}`,
      type: "readwise.source",
      revision: "a".repeat(64),
      due: Date.now() + 86_400_000,
    }));
    run.vendor.documents.set("doc-2", {
      id: "doc-2",
      category: "article",
      title: "Another",
      updated_at: later(run),
    });
    run.marfa.edit(readerRow(run, "only-here").id, { note: "Mine" });
    Object.assign(inReader(run, "only-here"), {
      notes: "Theirs",
      updated_at: later(run),
    });
    await run.once();
    expect(conditions(run)).toHaveProperty("readwise:reader-content-backlog");
    expect(inReader(run, "only-here").notes).toBe("Theirs");
    expect(readerRow(run, "only-here").properties["note"]).toBe("Theirs");
  });
});

describe("the color of a highlight that Reader manages, which only the export has", () => {
  /** An export that resumes past the highlight's page, while Reader lists only what changed. */
  async function resumedWithReader() {
    const run = await library({
      settings: readerOn,
      incremental: true,
      sources: 53,
      each: 1,
      pageSize: 1,
    });
    const { marfa, vendor } = run;
    together(run);
    const highlight = vendor.sources[0]?.highlights[0];
    if (highlight === undefined) throw new Error("no highlight");
    const before = "2026-09-01T09:00:00Z";
    Object.assign(highlight, { color: "yellow", updated_at: before });
    for (const document of vendor.documents.values())
      document.updated_at = before;
    for (let runs = 0; runs < 6; runs++) await run.once();
    run.nextDay();
    await run.once();
    expect(run.progress()?.["walk"]).toBeDefined();
    const { id } = readerRow(run, "hi-1");
    marfa.edit(id, { color: "blue" });
    return { ...run, id, highlight };
  }

  it("stays as Readwise later changed it", async () => {
    const run = await resumedWithReader();
    const at = later(run);
    Object.assign(run.highlight, { color: "green", updated_at: at });
    inReader(run, "hi-1").updated_at = at;
    await run.once();
    expect(run.vendor.writes).toEqual([]);
    expect(run.marfa.byId(run.id).properties["color"]).toBe("green");
    expect(conditions(run)).toHaveProperty(`conflict-lost:${run.id}`);
  });

  it("is replaced with a condition where Reader's time of change did not move, as in a complete run", async () => {
    const run = await resumedWithReader();
    Object.assign(run.highlight, { color: "green", updated_at: later(run) });
    await run.once();
    expect(run.highlight.color).toBe("blue");
    expect(conditions(run)).toHaveProperty(`conflict-kept:${run.id}`);
  });

  it("is sent where Readwise left it alone", async () => {
    const run = await resumedWithReader();
    await run.once();
    expect(run.highlight.color).toBe("blue");
    expect(conditions(run)).toEqual({});
  });
});

describe("Readwise Books that a run did not read", () => {
  const rated = (run: Awaited<ReturnType<typeof shelves>>, id: number) =>
    run.books.books.find((one) => one.id === id);

  it("sends no edit where Books can't be read, and sends it once it can", async () => {
    const run = await shelves();
    const { id } = run.books.book({ review: "First" });
    const list = run.books.list("Shelf");
    await run.once();
    run.edit(id, { review: "Mine" });
    run.marfa.edit(run.listRow(list.id).id, { title: "Mine" });
    run.vendor.fail("down", /^GET \/books\/api\/v1\/lists/);
    await run.once();
    expect(run.sent()).toEqual([]);
    expect(run.problems()).toHaveProperty("readwise:books");
    await run.once();
    expect(rated(run, id)?.review).toBe("Mine");
  });

  describe("where only lists are kept", () => {
    async function listsOnly() {
      const run = await shelves();
      const [one, two] = [run.books.list("One"), run.books.list("Two")];
      await run.once();
      const { mapping } = run.marfa;
      mapping.version += 1;
      mapping.kinds["book"] = { enabled: false } as never;
      await run.once();
      run.asked();
      return { ...run, one, two };
    }

    it("keeps a later name in Readwise, sends the edit of a list it left alone, and otherwise asks nothing", async () => {
      const run = await listsOnly();
      const [one, two] = [run.listRow(run.one.id), run.listRow(run.two.id)];
      run.marfa.edit(one.id, { title: "Mine" });
      run.marfa.edit(two.id, { title: "Mine too" });
      Object.assign(run.one, { name: "Theirs", updated: later(run) });
      const other = run.books.list("Never brought");
      await run.once();
      expect(run.one.name).toBe("Theirs");
      expect(run.marfa.byId(one.id).properties["title"]).toBe("Theirs");
      expect(run.two.name).toBe("Mine too");
      expect(
        run.asked().filter((line) => line.startsWith("GET lists")),
      ).toHaveLength(1);
      expect(() => run.listRow(other.id)).toThrow("no row");
      await run.once();
      expect(run.asked()).toEqual([]);
    });

    it("holds the edit while Books can't be read or no longer has the list, and says so", async () => {
      const run = await listsOnly();
      run.marfa.edit(run.listRow(run.one.id).id, { title: "Mine" });
      run.vendor.fail("down", /^GET \/books\/api\/v1\/lists/);
      await run.once();
      expect(run.sent()).toEqual([]);
      expect(run.problems()).toHaveProperty("readwise:books");
      const at = run.books.lists.indexOf(run.one);
      run.books.lists.splice(at, 1);
      await run.once();
      expect(run.sent()).toEqual([]);
      expect(run.problems()).toHaveProperty(
        `readwise:books-list-missing:primary:list:${run.one.id}`,
      );
      expect(run.problems()).not.toHaveProperty("readwise:books");
      run.books.lists.push(run.one);
      await run.once();
      expect(run.one.name).toBe("Mine");
      expect(run.problems()).toEqual({});
    });
  });

  it("reads the books changed in Marfa in one request, in the hour after a read of a library of many pages", async () => {
    const run = await shelves();
    run.books.paging.size = 1;
    const [one, two] = [
      run.books.book({ review: "First" }),
      run.books.book({ review: "First" }),
    ];
    await run.once();
    run.asked();
    await run.once();
    const quiet = run.asked();
    expect(quiet.filter((line) => line.startsWith("GET books"))).toEqual([]);

    run.books.paging.size = 1_000;
    run.edit(one.id, { review: "Mine" });
    run.edit(two.id, { review: "Mine" });
    Object.assign(rated(run, two.id) ?? {}, {
      review: "Theirs",
      updated: later(run),
    });
    await run.once();
    const reads = run.asked().filter((line) => line.startsWith("GET books?"));
    expect(reads).toHaveLength(1);
    expect(run.sent()).toEqual([
      ["PATCH books", { items: [{ id: one.id, review: "Mine" }] }],
    ]);
    expect(run.row(two.id).properties["review"]).toBe("Theirs");
  });
});
