import { describe, expect, it } from "vitest";
import { fixture, readerOn } from "./support.js";

type Run = Awaited<ReturnType<typeof fixture>>;
type Fields = NonNullable<Run["marfa"]["mapping"]["kinds"][string]["fields"]>;

const full = {
  id: 21,
  text: "Kindle passage",
  note: "My thoughts",
  color: "blue",
  // Readwise tags a highlight with its color.
  tags: [{ name: "Home" }, { name: "Work" }, { name: "blue" }],
  location: 120,
  location_type: "page",
  highlighted_at: "2026-10-01T09:00:00.000Z",
};

interface Kind {
  fields?: Fields;
  tags?: "none";
}

function quotes({ marfa }: Run, kind: Kind = {}): void {
  marfa.types.set("my.quote", {
    id: "my.quote",
    fields: { text: { type: "string" }, note: { type: "string" } },
  });
  marfa.mapping.version = 1;
  marfa.mapping.kinds["highlight"] = {
    enabled: true,
    target_type: "my.quote",
    tier: "feed",
    fields: { text: { from: "text" } },
    ...kind,
  };
  marfa.saveMapping();
}

async function mapped(
  highlight: Record<string, unknown> = full,
  kind?: Kind,
): Promise<Run> {
  const run = await fixture();
  run.vendor.sources.splice(0, Infinity, {
    user_book_id: 2,
    source: "kindle",
    title: "Book",
    author: "Writer",
    highlights: [structuredClone(highlight) as typeof full],
  });
  run.vendor.documents.clear();
  quotes(run, kind);
  return run;
}

function rowIn({ rows }: Run, type = "my.quote"): string {
  const [row] = rows(type);
  if (row === undefined) throw new Error("no row");
  return row.id;
}

async function binned(run: Run, id: string): Promise<void> {
  run.marfa.trash(id);
  await run.once();
}

async function restored(run: Run, id: string): Promise<void> {
  run.marfa.restore(id);
  await run.once();
}

const standing = ({ vendor }: Run) =>
  vendor.sources
    .flatMap(({ highlights }) => highlights)
    .filter((one) => one.is_deleted !== true)
    .map(({ tags, ...one }) => ({
      ...one,
      tags: (tags ?? []).map(({ name }) => name).sort(),
    }));

const conditions = ({ marfa }: Run) => JSON.stringify([...marfa.problems]);

describe("a highlight binned and restored under a mapping", () => {
  it.each([
    ["its text from a template", { text: { template: "> {{ text }}" } }],
    ["its text alone", { text: { from: "text" } }],
  ] as [string, Fields][])(
    "has all it had with %s and its tags left out",
    async (_how, fields) => {
      const run = await mapped(full, { fields, tags: "none" });
      await run.once();
      const id = rowIn(run);
      await binned(run, id);
      expect(standing(run)).toEqual([]);
      await restored(run, id);
      expect(standing(run)).toMatchObject([
        {
          ...full,
          id: expect.any(Number) as number,
          tags: ["Home", "Work", "blue"],
        },
      ]);
      expect(conditions(run)).not.toContain("aren't known");
    },
  );

  it.each(["my.quote", "readwise.highlight"])(
    "is under the same title and author on %s when sources are off",
    async (type) => {
      const run = await mapped();
      if (type !== "my.quote") delete run.marfa.mapping.kinds["highlight"];
      run.marfa.mapping.kinds["source"] = { enabled: false };
      run.marfa.saveMapping();
      await run.once();
      const id = rowIn(run, type);
      await binned(run, id);
      await restored(run, id);
      expect(standing(run)).toMatchObject([
        { text: full.text, note: full.note, color: full.color },
      ]);
      expect(
        run.vendor.sources
          .filter(({ highlights }) =>
            highlights.some((one) => one.is_deleted !== true),
          )
          .map(({ title, author }) => [title, author]),
      ).toEqual([["Book", "Writer"]]);
    },
  );

  it("takes what the person changed and cleared in the bin over what Readwise held", async () => {
    const run = await mapped(full, {
      fields: { text: { from: "text" }, note: { from: "note" } },
    });
    await run.once();
    const id = rowIn(run);
    await binned(run, id);
    run.marfa.edit(id, { text: "My words", note: null });
    await run.once();
    await restored(run, id);
    expect(standing(run)).toMatchObject([
      { text: "My words", note: "", color: "blue" },
    ]);
  });

  it("is still at Readwise when what the mapping leaves out is too long to keep", async () => {
    const run = await mapped({ ...full, note: "é".repeat(5000) });
    await run.once();
    const id = rowIn(run);
    const stays =
      "Marfa leaves out the note, color, and location of this highlight, which is too long to keep for a restore, so it stays in Readwise though it is in the bin in Marfa";
    await binned(run, id);
    expect(conditions(run)).toContain(stays);
    await run.once();
    expect(conditions(run)).toContain(stays);
    await restored(run, id);
    expect(standing(run)).toHaveLength(1);
    expect(run.vendor.writes).toEqual([]);
    expect(conditions(run)).not.toContain(stays);
    await binned(run, id);
    expect(conditions(run)).toContain(stays);
    run.marfa.purgeById(id);
    await run.once();
    expect(standing(run)).toEqual([]);
  });

  it("has all it had when the answer to the delete was lost and it was sent again", async () => {
    const run = await mapped();
    await run.once();
    const id = rowIn(run);
    run.marfa.trash(id);
    run.vendor.uncertain();
    await run.once();
    expect(standing(run)).toEqual([]);
    await run.once();
    await restored(run, id);
    expect(standing(run)).toMatchObject([
      { note: "My thoughts", color: "blue" },
    ]);
  });

  it("has a note that a mapping saved while it was in the bin carries for the first time", async () => {
    const run = await mapped();
    await run.once();
    const id = rowIn(run);
    await binned(run, id);
    quotes(run, { fields: { text: { from: "text" }, note: { from: "note" } } });
    await run.once();
    await restored(run, id);
    await run.once();
    expect(standing(run)).toMatchObject([
      { note: "My thoughts", color: "blue" },
    ]);
    expect(run.marfa.byId(id).properties["note"]).toBe("My thoughts");
  });

  it("is without a note that Readwise cleared between a failed delete and the next", async () => {
    const run = await mapped({ id: 21, text: full.text, note: "Old" });
    await run.once();
    const id = rowIn(run);
    run.vendor.fail("down", /^DELETE/);
    await binned(run, id);
    const [held] = run.vendor.sources[0]?.highlights ?? [];
    if (held === undefined) throw new Error("no highlight");
    expect(held.is_deleted).not.toBe(true);
    held.note = "";
    await run.once();
    expect(standing(run)).toEqual([]);
    await restored(run, id);
    expect(standing(run)).toMatchObject([{ text: full.text, note: "" }]);
    expect(conditions(run)).not.toContain("aren't known");
  });

  it.each([
    ["is still in Reader when its text was edited", { text: "Mine" }, true],
    ["is deleted when nothing was edited", undefined, false],
  ])(
    "%s and its passage is too long to keep, with nothing mapped",
    async (_what, edit, stays) => {
      const run = await fixture(readerOn);
      const long = "é".repeat(5000);
      const document = run.vendor.documents.get("hi-1");
      const exported = run.vendor.sources[0]?.highlights[0];
      if (!document || !exported) throw new Error("no highlight");
      document.content = exported.text = long;
      await run.once();
      await run.once();
      const row = run
        .rows("readwise.highlight")
        .find(({ properties }) => properties["text"] === long);
      if (row === undefined) throw new Error("no row");
      if (edit !== undefined) run.marfa.edit(row.id, edit);
      await binned(run, row.id);
      expect(run.vendor.documents.has("hi-1")).toBe(stays);
      if (stays)
        expect(conditions(run)).toContain(
          "Marfa leaves out the original text of this highlight, which is too long to keep for a restore, so it stays in Readwise though it is in the bin in Marfa",
        );
    },
  );

  it("has all it had when it went to the bin again before it was made again whole", async () => {
    const run = await mapped();
    await run.once();
    const id = rowIn(run);
    await binned(run, id);
    run.vendor.fail("down", /^PATCH/);
    await restored(run, id);
    expect(standing(run)).toMatchObject([{ note: "" }]);
    await binned(run, id);
    expect(standing(run)).toEqual([]);
    await restored(run, id);
    expect(standing(run)).toMatchObject([
      { note: "My thoughts", color: "blue" },
    ]);
  });

  it("is said to be gone from Readwise when it can't be made again", async () => {
    const run = await mapped();
    await run.once();
    const id = rowIn(run);
    await binned(run, id);
    run.marfa.edit(id, { text: "" });
    await restored(run, id);
    expect(conditions(run)).toContain(
      "Readwise does not take a highlight without text; the highlight itself is gone from Readwise",
    );
  });

  it("names what isn't known when it was gone from Readwise before the bin", async () => {
    const run = await mapped();
    await run.once();
    const id = rowIn(run);
    const held = run.vendor.sources[0]?.highlights[0];
    if (held === undefined) throw new Error("no highlight");
    held.is_deleted = true;
    await binned(run, id);
    await restored(run, id);
    expect(standing(run)).toMatchObject([{ text: full.text, note: "" }]);
    expect(conditions(run)).toContain("aren't known");
  });

  it("stays in Reader until Readwise can say its color", async () => {
    const run = await fixture(readerOn);
    const passed = run.vendor.sources[0]?.highlights.splice(0) ?? [];
    quotes(run);
    await run.once();
    const row = run
      .rows("my.quote")
      .find(({ properties }) => properties["text"] === "Reader passage");
    if (row === undefined) throw new Error("no row");
    await binned(run, row.id);
    expect(run.vendor.documents.has("hi-1")).toBe(true);
    expect(conditions(run)).toContain(
      "The mapping leaves out this highlight's color",
    );
    run.vendor.sources[0]?.highlights.push(...passed);
    await run.once();
    await run.once();
    expect(run.vendor.documents.has("hi-1")).toBe(false);
  });

  it.each([
    ["on", "text", readerOn, ["text"]],
    ["off", "text", {}, ["text"]],
    ["off", "text and ID", {}, ["text", "readwise_id"]],
  ] as const)(
    "leaves Reader once Readwise says its color, made in Marfa and binned before then, with Reader %s and a type of its %s",
    async (_, __, settings, names) => {
      const run = await fixture(settings);
      quotes(run, {
        fields: Object.fromEntries(names.map((from) => [from, { from }])),
      });
      Object.assign(run.vendor.documents.get("doc-1") ?? {}, {
        html_content: "<p>Made in Marfa</p>",
      });
      await run.once();
      const { id } = run.marfa.insert(
        undefined,
        { text: "Made in Marfa" },
        "my.quote",
      );
      const source = run.marfa.row("primary:source:1").id;
      run.marfa.drawEdge(id, source, "excerpt-of");
      run.vendor.readerReaches(false);
      await run.once();
      await binned(run, id);
      const made = () =>
        [...run.vendor.documents.values()].filter(
          ({ content }) => content === "Made in Marfa",
        );
      expect(made()).toHaveLength(1);
      run.vendor.readerReaches(true);
      const [passed] = run.vendor.sources[0]?.highlights.slice(-1) ?? [];
      Object.assign(passed ?? {}, { color: "pink" });
      await run.once();
      await run.once();
      expect(made()).toEqual([]);
      expect(conditions(run)).not.toContain("later run");
      await restored(run, id);
      await run.once();
      expect(standing(run)).toContainEqual(
        expect.objectContaining({ text: "Made in Marfa", color: "pink" }),
      );
    },
  );

  it.each([
    ["with", "Note"],
    ["in a document of its own under", undefined],
  ])(
    "is marked in its document again with its note, tags and color, the note held %s it in Reader",
    async (_where, held) => {
      const run = await fixture(readerOn);
      const marked = run.vendor.sources[0]?.highlights[0];
      const document = run.vendor.documents.get("hi-1");
      const article = run.vendor.documents.get("doc-1");
      if (!marked || !document || !article) throw new Error("no highlight");
      marked.color = "pink";
      article.html_content = "<p>Reader passage</p>";
      document.tags = { Home: { name: "Home" } };
      if (held === undefined) {
        delete document.notes;
        run.vendor.documents.set("note-1", {
          id: "note-1",
          category: "note",
          parent_id: "hi-1",
          content: "Note",
        });
      }
      run.marfa.mapping.kinds["source"] = { enabled: false };
      quotes(run, {
        fields: { text: { template: "> {{ text }}" } },
        tags: "none",
      });
      await run.once();
      await run.once();
      const row = run
        .rows("my.quote")
        .find(({ properties }) =>
          String(properties["canonical_key"]).endsWith(":hi-1"),
        );
      if (row === undefined) throw new Error("no row");
      await binned(run, row.id);
      expect(run.vendor.documents.has("hi-1")).toBe(false);
      await restored(run, row.id);
      expect([...run.vendor.documents.values()]).toContainEqual(
        expect.objectContaining({
          parent_id: "doc-1",
          content: "Reader passage",
          notes: "Note",
          tags: { Home: { name: "Home" } },
        }),
      );
      expect(standing(run)).toContainEqual(
        expect.objectContaining({ note: "Note", color: "pink" }),
      );
    },
  );
});

describe("a highlight that Readwise changed just before the bin, which no run had read", () => {
  async function changed(to: Partial<typeof full>, kind?: Kind) {
    const run = await mapped(full, kind);
    if (kind === undefined) {
      delete run.marfa.mapping.kinds["highlight"];
      run.marfa.saveMapping();
    }
    await run.once();
    const id = rowIn(run, kind ? "my.quote" : "readwise.highlight");
    const held = run.vendor.sources[0]?.highlights[0];
    if (held === undefined) throw new Error("no highlight");
    Object.assign(held, to);
    return { run, id };
  }
  const theirs = {
    note: "Written in Readwise",
    color: "pink",
    tags: [{ name: "Home" }, { name: "New" }],
  };

  it("has its note, color and tags, on its row too", async () => {
    const { run, id } = await changed(theirs);
    await binned(run, id);
    expect(standing(run)).toEqual([]);
    await restored(run, id);
    await run.once();
    const [made] = standing(run);
    expect(made).toMatchObject({
      ...theirs,
      text: full.text,
      tags: expect.arrayContaining(["Home", "New"]) as string[],
    });
    expect(made?.tags).not.toContain("Work");
    expect(run.marfa.byId(id).properties).toMatchObject({
      note: theirs.note,
      readwise_color: "pink",
    });
    expect(run.marfa.tags.get(id)).not.toContain("Work");
  });

  it.each(["before", "after"])(
    "goes by the later note where a person wrote one %s Readwise's",
    async (when) => {
      const { run, id } = await changed({});
      run.marfa.advance(Math.max(0, Date.now() - run.marfa.time) + 5_000);
      const write = {
        mine: () => run.marfa.edit(id, { note: "Mine" }),
        theirs: () =>
          Object.assign(run.vendor.sources[0]?.highlights[0] ?? {}, {
            note: "Readwise's",
            updated_at: new Date(run.marfa.time).toISOString(),
          }),
      };
      write[when === "before" ? "mine" : "theirs"]();
      run.marfa.advance(60_000);
      write[when === "before" ? "theirs" : "mine"]();
      run.marfa.advance(60_000);
      await binned(run, id);
      await restored(run, id);
      const [says, wins] =
        when === "before"
          ? ["conflict-lost", "Readwise's"]
          : ["conflict-kept", "Mine"];
      expect(conditions(run)).toContain(`${says}:${id}`);
      await run.once();
      await run.once();
      expect(standing(run)).toMatchObject([{ note: wins }]);
      expect(run.marfa.byId(id).properties["note"]).toBe(wins);
    },
  );

  it("is without the note that Readwise cleared", async () => {
    const { run, id } = await changed({ note: "" });
    await binned(run, id);
    await restored(run, id);
    await run.once();
    expect(standing(run)).toMatchObject([{ text: full.text, note: "" }]);
    expect(run.marfa.byId(id).properties["note"] ?? "").toBe("");
  });

  it("goes by the note a person wrote in the bin", async () => {
    const { run, id } = await changed(theirs);
    await binned(run, id);
    run.marfa.edit(id, { note: "Mine" });
    await restored(run, id);
    expect(standing(run)).toMatchObject([{ note: "Mine", color: "pink" }]);
  });

  it("has it all where a mapping carries the note and leaves the color out", async () => {
    const { run, id } = await changed(theirs, {
      fields: { text: { from: "text" }, note: { from: "note" } },
      tags: "none",
    });
    await binned(run, id);
    await restored(run, id);
    await run.once();
    expect(standing(run)).toMatchObject([
      { note: theirs.note, color: theirs.color },
    ]);
    expect(run.marfa.byId(id).properties["note"]).toBe(theirs.note);
  });

  it("has it where the answer to the delete was lost and it was sent again", async () => {
    const { run, id } = await changed(theirs);
    run.marfa.trash(id);
    run.vendor.uncertain();
    await run.once();
    expect(standing(run)).toEqual([]);
    await run.once();
    await restored(run, id);
    expect(standing(run)).toMatchObject([{ note: theirs.note }]);
  });

  it("stays in Readwise where the note is too long to keep", async () => {
    const note = "é".repeat(5000);
    const { run, id } = await changed({ note });
    await binned(run, id);
    expect(standing(run)).toMatchObject([{ note }]);
    expect(conditions(run)).toContain(
      `the vendor changed note of ${id} just before it went to the bin, and Marfa has no room to keep that for a restore`,
    );
  });

  it("has the note that Reader changed", async () => {
    const run = await fixture(readerOn);
    const article = run.vendor.documents.get("doc-1");
    const document = run.vendor.documents.get("hi-1");
    if (!article || !document) throw new Error("no highlight");
    article.html_content = "<p>Reader passage</p>";
    await run.once();
    await run.once();
    const row = run
      .rows("readwise.highlight")
      .find(({ properties }) =>
        String(properties["canonical_key"]).endsWith(":hi-1"),
      );
    if (row === undefined) throw new Error("no row");
    document.notes = "Written in Reader";
    await binned(run, row.id);
    expect(run.vendor.documents.has("hi-1")).toBe(false);
    await restored(run, row.id);
    expect([...run.vendor.documents.values()]).toContainEqual(
      expect.objectContaining({
        category: "highlight",
        content: "Reader passage",
        notes: "Written in Reader",
      }),
    );
    expect(run.marfa.byId(row.id).properties["note"]).toBe("Written in Reader");
  });
});
