import { afterEach, describe, expect, it, vi } from "vitest";
import { pastTheLimit } from "./carrying.js";
import { fixture, readerOn } from "./support.js";

afterEach(() => {
  vi.useRealTimers();
});

type Run = Awaited<ReturnType<typeof fixture>>;

const book = {
  user_book_id: 2,
  source: "kindle",
  title: "Book",
  author: "A. Writer",
  category: "books",
};
const excerpt = "excerpt-of";

async function library(
  ...sources: Run["vendor"]["sources"]
): Promise<Run & { highlight: (under: string, text: string) => string }> {
  const run = await fixture();
  run.vendor.sources.splice(0, Infinity, ...structuredClone(sources));
  run.vendor.documents.clear();
  return {
    ...run,
    highlight: (under, text) => {
      const { id } = run.marfa.insert(
        undefined,
        { text, account: "primary" },
        "readwise.highlight",
      );
      run.marfa.drawEdge(id, under, excerpt);
      return id;
    },
  };
}

const posted = ({ vendor }: Run) =>
  vendor.writes.filter(({ method }) => method === "POST").length;
const under = ({ marfa }: Run, id: string) =>
  marfa.edges
    .filter((edge) => edge.from_id === id && edge.edge_type === excerpt)
    .map((edge) => edge.to_id);
const problems = ({ marfa }: Run) =>
  Object.keys(marfa.problems.get("readwise") ?? {});

describe("a highlight made in Marfa", () => {
  it("stays under the source it was made in, which Readwise's own copy of it never joins", async () => {
    const run = await library({ ...book, highlights: [] });
    await run.once();
    const source = run.marfa.row("primary:source:2").id;
    const made = run.highlight(source, "Made in Marfa");
    run.marfa.edit(source, { progress: "finished" });
    await run.once();
    await run.once();
    await run.once({ readwise_reader: true });
    expect(posted(run)).toBe(1);
    expect(run.vendor.sources.map((one) => one.source)).toEqual([
      "kindle",
      "marfa",
    ]);
    expect(run.rows("readwise.highlight").map((row) => row.id)).toEqual([made]);
    expect(run.rows("readwise.source").map((row) => row.id)).toEqual([source]);
    expect(under(run, made)).toEqual([source]);
    expect(run.marfa.byId(source).properties["progress"]).toBe("finished");
    expect(problems(run)).toEqual([]);
  });

  it("is made again when it comes back from the bin, and deleted once when it goes there", async () => {
    const run = await library({
      ...book,
      highlights: [{ id: 21, text: "Kindle passage", note: "Mine" }],
    });
    await run.once();
    const { id } = run.marfa.row("primary:highlight:21");
    run.marfa.trash(id);
    await run.once();
    await run.once();
    expect(run.vendor.writes).toEqual([
      { method: "DELETE", path: "/v2/highlights/21/", body: {} },
    ]);
    run.marfa.restore(id);
    await run.once();
    run.marfa.edit(id, { note: "Mine again" });
    await run.once();
    const [own] = run.vendor.sources.filter((one) => one.source === "marfa");
    expect(own?.highlights).toMatchObject([
      { text: "Kindle passage", note: "Mine again" },
    ]);
    const made = String(own?.highlights[0]?.id);
    const [row] = run.rows("readwise.highlight");
    expect(run.rows("readwise.highlight")).toHaveLength(1);
    expect(row).toMatchObject({
      id,
      state: "active",
      properties: {
        canonical_key: `primary:highlight:${made}`,
        readwise_id: made,
        readwise_source: "marfa",
      },
    });
    expect(under(run, id)).toEqual([run.marfa.row("primary:source:2").id]);
    expect(posted(run)).toBe(1);
    expect(problems(run)).toEqual([]);
  });
});

it("keeps in Readwise a highlight that goes to the bin with its source, and makes none on its restore", async () => {
  const run = await library({
    ...book,
    highlights: [{ id: 21, text: "Kindle passage" }],
  });
  await run.once();
  const source = run.marfa.row("primary:source:2").id;
  const { id } = run.marfa.row("primary:highlight:21");
  run.marfa.trash(source);
  await run.once();
  await run.once();
  expect(run.marfa.byId(id).state).toBe("trashed");
  run.marfa.restore(source);
  await run.once();
  await run.once();
  expect(run.marfa.byId(id).state).toBe("active");
  expect(run.vendor.writes).toEqual([]);
  expect(problems(run)).toEqual([]);
  // The witness: binned on its own, it is deleted there.
  run.marfa.trash(id);
  await run.once();
  expect(run.vendor.writes).toEqual([
    { method: "DELETE", path: "/v2/highlights/21/", body: {} },
  ]);
});

describe.each(["Highlights", "Reader"])(
  "deleted in %s while in the bin with its source",
  (api) => {
    const isReader = api === "Reader";
    const settings = isReader ? readerOn : {};
    async function binned() {
      const run = await library(
        {
          ...book,
          ...(isReader && { source: "reader", external_id: "doc-2" }),
          highlights: [
            { id: 21, external_id: "hi-21", text: "Lost", note: "" },
            { id: 22, external_id: "hi-22", text: "Kept", note: "" },
          ],
        },
        { ...book, user_book_id: 3, title: "Other", highlights: [] },
      );
      if (isReader) {
        run.vendor.documents.set("doc-2", {
          id: "doc-2",
          category: "article",
          title: "Book",
          location: "new",
          html_content: "<p>Lost, and Kept</p>",
        });
        for (const [id, content] of [
          ["hi-21", "Lost"],
          ["hi-22", "Kept"],
        ] as const)
          run.vendor.documents.set(id, {
            id,
            category: "highlight",
            parent_id: "doc-2",
            content,
            notes: "",
          });
      }
      await run.once(settings);
      const source = run.rows("readwise.highlight").map(({ id }) => id);
      const [above] = under(run, source[0] ?? "");
      if (above === undefined) throw new Error("the highlight has no source");
      run.marfa.trash(above);
      await run.once(settings);
      const lose = (...ids: number[]) => {
        for (const id of ids) {
          const one = run.vendor.sources[0]?.highlights.find(
            (each) => each.id === id,
          );
          if (one !== undefined) one.is_deleted = true;
          run.vendor.documents.delete(`hi-${String(id)}`);
        }
      };
      const states = () =>
        Object.fromEntries(
          run
            .rows("readwise.highlight")
            .map((row) => [String(row.properties["text"]), row.state]),
        );
      const restored = async () => {
        run.marfa.restore(above);
        await run.once(settings);
        await run.once(settings);
      };
      return { run, lose, states, restored };
    }

    it("is archived once the source is restored, and is not made again", async () => {
      const { run, lose, states, restored } = await binned();
      lose(21);
      await run.once(settings);
      await restored();
      expect(states()).toEqual({ Lost: "archived", Kept: "active" });
      expect(run.vendor.writes).toEqual([]);
      expect(problems(run)).toEqual([]);
    });

    it("is archived with every other of a source deleted there too", async () => {
      const { run, lose, states, restored } = await binned();
      lose(21, 22);
      const [source] = run.vendor.sources;
      if (source !== undefined) source.is_deleted = true;
      run.vendor.documents.delete("doc-2");
      await run.once(settings);
      await restored();
      expect(states()).toEqual({ Lost: "archived", Kept: "archived" });
      expect(run.vendor.writes).toEqual([]);
    });
  },
);

it("goes on carrying edits, and says what to do, where the highlights moved to a third type before a create was answered", async () => {
  const run = await library({
    ...book,
    highlights: [{ id: 21, text: "Kindle passage" }],
  });
  const string = { type: "string" };
  const onto = (id: string) => {
    run.marfa.types.set(id, { id, fields: { text: string, note: string } });
    run.marfa.mapping.version += 1;
    run.marfa.mapping.kinds["highlight"] = {
      enabled: true,
      target_type: id,
      tier: "feed",
      fields: { text: { from: "text" }, note: { from: "note" } },
    };
    run.marfa.saveMapping();
  };
  onto("my.quote");
  await run.once();
  const source = run.marfa.row("primary:source:2").id;
  const { id } = run.marfa.insert(undefined, { text: "Mine" }, "my.quote");
  run.marfa.drawEdge(id, source, excerpt);
  run.vendor.fail("lost", /^POST/);
  await run.once();
  expect(posted(run)).toBe(1);

  onto("my.clipping");
  run.vendor.sources[0]?.highlights.push({ id: 22, text: "Marked since" });
  run.marfa.edit(source, { title: "Renamed" });
  await run.once();
  await run.once();
  expect(run.vendor.sources[0]?.title).toBe("Renamed");
  expect(run.rows("my.clipping")).toEqual([]);
  expect(
    run.marfa.problems.get("readwise")?.["readwise:create-unconfirmed"],
  ).toContain("mapping-former:highlight");

  run.marfa.mapping.rewrites = [
    {
      number: 1,
      version: run.marfa.mapping.version,
      kinds: ["highlight"],
      requested_at: new Date().toISOString(),
    },
  ];
  await run.once();
  await run.once();
  expect(posted(run)).toBe(2);
  expect(
    run
      .rows("my.clipping")
      .map(({ properties }) => properties["text"])
      .sort(),
  ).toEqual(["Kindle passage", "Marked since", "Mine"]);
  expect(run.vendor.sources.at(-1)?.highlights).toHaveLength(1);
  expect(problems(run)).toEqual([]);
});

it("a highlight made in Marfa comes in once where Readwise put off its note and its item left the type", async () => {
  const run = await library({ ...book, highlights: [] });
  await run.once();
  const id = run.highlight(run.marfa.row("primary:source:2").id, "Mine");
  run.marfa.edit(id, { note: "And a note" });
  run.vendor.fail("throttled", /^PATCH/);
  await expect(run.once()).rejects.toThrow("vendor requests wait");
  expect(posted(run)).toBe(1);
  run.marfa.retype(id, "test.other");
  pastTheLimit();
  await run.once();
  expect(run.rows("readwise.highlight")).toEqual([]);
  expect(problems(run)).toContain("readwise:create-unconfirmed");
  expect(problems(run)).toContain(`outbound-pending:${id}`);
  run.marfa.retype(id, "readwise.highlight");
  await run.once();
  expect(run.rows("readwise.highlight").map((row) => row.id)).toEqual([id]);
  expect(run.vendor.sources.at(-1)?.highlights).toMatchObject([
    { text: "Mine", note: "And a note" },
  ]);
  expect(problems(run)).toEqual([]);
});

it.each([
  ["Reader", "lost", 1],
  ["Reader", "down", 0],
  ["Readwise", "lost", 1],
  ["Readwise", "down", 0],
] as const)(
  "still has at %s a highlight restored after its delete was %s",
  async (api, fault, creates) => {
    const run = await fixture({ readwise_reader: true });
    await run.once();
    const inReader = api === "Reader";
    const { id } = run.marfa.row(`primary:highlight:${inReader ? "11" : "21"}`);
    run.marfa.trash(id);
    run.vendor.fail(fault, /^DELETE/);
    await run.once();
    run.marfa.restore(id);
    for (let runs = 0; runs < 3; runs++) await run.once();
    const row = run.marfa.byId(id);
    expect(row.state).toBe("active");
    const standing = run.vendor.sources
      .flatMap(({ highlights }) => highlights)
      .filter((one) => one.is_deleted !== true);
    const said = String(row.properties["text"]);
    expect(standing.filter(({ text }) => text === said)).toHaveLength(1);
    expect(standing).toHaveLength(2);
    expect(Math.sign(posted(run))).toBe(creates);
    expect(run.rows("readwise.highlight")).toHaveLength(2);
    expect(problems(run)).toEqual([]);
  },
);

describe("what Readwise changed while a row was in the bin comes with its restore", () => {
  const old = "2026-01-01T00:00:00Z";
  it.each([
    ["a highlight whose delete failed", "primary:highlight:21", "note"],
    ["a Reader highlight whose delete failed", "primary:highlight:11", "note"],
    ["a source", "primary:source:2", "title"],
    ["a Reader document", "primary:source:1", "title"],
  ])("of %s", async (_, link, field) => {
    const run = await fixture(readerOn, true);
    const { sources, documents } = run.vendor;
    const [article, book] = sources;
    const [passage] = article?.highlights ?? [];
    const [highlight] = book?.highlights ?? [];
    // Longer ago than a run reads again.
    const age = () => {
      for (const one of [...documents.values(), article, book])
        Object.assign(one ?? {}, { updated_at: old });
      for (const one of [passage, highlight])
        Object.assign(one ?? {}, { updated_at: old });
    };
    age();
    await run.once();
    const { id } = run.marfa.row(link);
    run.marfa.trash(id);
    run.vendor.fail("down", /^DELETE/);
    await run.once();
    const theirs = { updated_at: new Date().toISOString() };
    if (field === "note") {
      Object.assign(highlight ?? {}, theirs, { note: "Theirs" });
      Object.assign(passage ?? {}, theirs, { note: "Theirs" });
      Object.assign(documents.get("hi-1") ?? {}, theirs, { notes: "Theirs" });
    } else {
      Object.assign(book ?? {}, theirs, { title: "Theirs" });
      Object.assign(documents.get("doc-1") ?? {}, theirs, { title: "Theirs" });
    }
    run.vendor.fail("down", /^DELETE/);
    await run.once();
    age();
    run.marfa.restore(id);
    await run.once();
    const row = run.marfa.byId(id);
    expect([row.state, row.properties[field]]).toEqual(["active", "Theirs"]);
    expect(run.vendor.writes).toEqual([]);
    expect(problems(run)).toEqual([]);
  });
});

it.each([
  ["a source of Marfa's own", false, false],
  ["a document, Reader off", true, false],
  ["a document, Reader on", true, true],
])(
  "leaves what a create in %s with no answer made, once its highlight is binned, until its new item is",
  async (_, onDocument, reader) => {
    const run = await fixture({ readwise_reader: reader });
    const article = run.vendor.documents.get("doc-1");
    if (article) article.html_content = "<p>Reader passage, a new one</p>";
    await run.once();
    const before = run.rows("readwise.highlight").length;
    const { id } = run.marfa.insert(
      undefined,
      { text: "a new one" },
      "readwise.highlight",
    );
    const source = onDocument
      ? run.marfa.row("primary:source:1").id
      : run.marfa.insert(undefined, { title: "Letters" }, "readwise.source").id;
    run.marfa.drawEdge(id, source, excerpt);
    run.vendor.fail("lost", /^POST/);
    await run.once();
    expect(posted(run)).toBe(1);
    run.marfa.trash(id);
    const made = () =>
      run.vendor.sources
        .flatMap(({ highlights }) => highlights)
        .filter((one) => one.text === "a new one" && one.is_deleted !== true);
    await run.once();
    expect(problems(run)).toContain(`highlight-left:${id}`);
    for (let runs = 0; runs < 3; runs++) await run.once();
    expect(made()).toHaveLength(1);
    expect(problems(run)).toEqual([]);
    expect(run.marfa.byId(id).state).toBe("trashed");
    expect(run.rows("readwise.highlight")).toHaveLength(before + 2);
    const left = run
      .rows("readwise.highlight")
      .find((one) => one.id !== id && one.properties["text"] === "a new one");
    if (left === undefined) throw new Error("it did not come in");
    run.marfa.trash(left.id);
    for (let runs = 0; runs < 3; runs++) await run.once();
    expect(made()).toEqual([]);
    expect(run.rows("readwise.highlight")).toHaveLength(before + 2);
  },
);

it.each([
  ["on", true, true],
  ["off", false, true],
  ["off and the edit never read over", false, false],
])(
  "makes a highlight from Reader again in Reader as the row it was, Reader %s",
  async (_, reader, readSince) => {
    const run = await fixture({ readwise_reader: reader }, true);
    const article = run.vendor.documents.get("doc-1");
    if (article) article.html_content = "<p>Reader passage, Export passage</p>";
    await run.once();
    await run.once();
    const source = run.marfa.row("primary:source:1").id;
    const { id } = run.marfa.row("primary:highlight:11");
    for (const one of run.vendor.sources)
      if (!readSince) one.updated_at = "2026-01-01T00:00:00Z";
    run.marfa.edit(id, { text: "My own words" });
    await run.once();
    await run.once();
    run.marfa.trash(id);
    await run.once();
    for (const one of run.vendor.sources) delete one.updated_at;
    expect(run.vendor.documents.has("hi-1")).toBe(false);
    run.marfa.restore(id);
    for (let runs = 0; runs < 3; runs++) await run.once();
    const [made] = [...run.vendor.documents.values()].filter(
      (one) => one.category === "highlight",
    );
    expect(made).toMatchObject({
      content: reader ? "Reader passage" : "Export passage",
      notes: "Note",
    });
    const exported = run.vendor.sources[0]?.highlights.find(
      (one) => one.is_deleted !== true,
    );
    expect(exported?.external_id).toBe(made?.id);
    const rows = run
      .rows("readwise.highlight")
      .filter(({ source_id }) => source_id !== "primary:highlight:21");
    expect(rows).toMatchObject([{ id, state: "active" }]);
    expect(rows[0]?.properties).toMatchObject({
      text: "My own words",
      [reader ? "reader_id" : "external_id"]: made?.id,
      readwise_id: String(exported?.id),
    });
    expect(under(run, id)).toEqual([source]);
    expect(run.vendor.writes.map(({ method }) => method)).toEqual([
      "DELETE",
      "POST",
      "PATCH",
    ]);
    expect(problems(run)).toEqual([]);
  },
);

it.each([false, true])(
  "keeps a highlight made on a document under it, Reader on: %s",
  async (reader) => {
    const run = await fixture({ readwise_reader: reader });
    const article = run.vendor.documents.get("doc-1");
    if (article) article.html_content = "<p>Reader passage, a new one</p>";
    await run.once();
    const source = run.marfa.row("primary:source:1").id;
    const { id } = run.marfa.insert(
      undefined,
      { text: "a new one", account: "primary" },
      "readwise.highlight",
    );
    run.marfa.drawEdge(id, source, excerpt);
    for (let runs = 0; runs < 3; runs++) {
      await run.once();
      expect(under(run, id)).toEqual([source]);
    }
    expect(run.marfa.byId(id).properties).toMatchObject({
      reader_managed: true,
      readwise_id: expect.any(String) as unknown,
    });
    expect(run.rows("readwise.highlight")).toHaveLength(3);
    expect(posted(run)).toBe(1);
    expect(problems(run)).toEqual([]);
  },
);

it("gives a source made in Marfa its Readwise ID with its first highlight, and keeps all the person wrote on it", async () => {
  const run = await library();
  const written = {
    title: "Letters",
    author: "Seneca",
    category: "book",
    description: "On time",
    notes: "Read twice",
    image_url: "https://example.com/cover.png",
    account: "primary",
  };
  await run.once();
  const { id } = run.marfa.insert(undefined, { ...written }, "readwise.source");
  await run.once();
  expect(run.vendor.writes).toEqual([]);
  expect(run.marfa.byId(id).properties["canonical_key"]).toBe(
    `primary:unsent-source:${id}`,
  );
  run.highlight(id, "Life is long enough");
  await run.once();
  const own = String(run.vendor.sources[0]?.user_book_id);
  expect(run.marfa.byId(id).properties).toMatchObject({
    ...written,
    canonical_key: `primary:source:${own}`,
    readwise_id: own,
  });
  run.marfa.edit(id, { title: "Letters on Ethics", notes: "Read again" });
  await run.once();
  await run.once();
  expect(run.vendor.sources[0]?.title).toBe("Letters on Ethics");
  expect(run.marfa.byId(id).properties).toMatchObject({
    title: "Letters on Ethics",
    notes: "Read again",
  });
  const second = run.highlight(id, "Omnia aliena sunt");
  await run.once();
  await run.once();
  expect(run.rows("readwise.source")).toHaveLength(1);
  expect(under(run, second)).toEqual([id]);
  expect(problems(run)).toEqual([]);
});

it.each([false, true])(
  "sends the tags, title and category of a source made in Marfa once Readwise has it, edited first: %s",
  async (edited) => {
    const run = await library();
    const { id } = run.marfa.insert(
      undefined,
      { title: "Letters", category: "books", account: "primary" },
      "readwise.source",
    );
    run.marfa.setTags(id, ["stoic"]);
    await run.once();
    if (edited) {
      run.marfa.edit(id, { title: "Essays", category: "articles" });
      run.marfa.setTags(id, ["stoic", "late"]);
    }
    await run.once();
    expect(run.vendor.writes).toEqual([]);
    run.highlight(id, "Life is long enough");
    // Its create reaches Readwise and loses its answer, and the person writes on.
    run.vendor.uncertain();
    await run.once();
    run.marfa.edit(id, { author: "Seneca" });
    for (let runs = 0; runs < 3; runs++) await run.once();
    const row = run.marfa.byId(id);
    const held = edited
      ? { title: "Essays", category: "articles" }
      : { title: "Letters", category: "books" };
    const tags = edited ? ["stoic", "late"] : ["stoic"];
    expect(row.properties).toMatchObject({ ...held, author: "Seneca" });
    expect(run.marfa.tags.get(id)).toEqual(tags);
    expect(run.vendor.sources).toHaveLength(1);
    expect(run.vendor.sources[0]).toMatchObject({
      ...held,
      author: "Seneca",
      book_tags: tags.map((name) => ({ name })),
    });
    expect(problems(run)).toEqual([]);
  },
);

it("makes a source and a highlight whose rows name no account its own, and says so of one that names another", async () => {
  const run = await library();
  await run.once();
  const source = run.marfa.insert(
    undefined,
    { title: "Letters" },
    "readwise.source",
  ).id;
  const { id } = run.marfa.insert(
    undefined,
    { text: "Life is long enough" },
    "readwise.highlight",
  );
  run.marfa.drawEdge(id, source, excerpt);
  const typed = run.marfa.insert(
    undefined,
    { text: "Omnia aliena sunt", account: "primry" },
    "readwise.highlight",
  ).id;
  run.marfa.drawEdge(typed, source, excerpt);
  await run.once();
  await run.once();
  expect(run.vendor.sources[0]?.highlights).toHaveLength(1);
  for (const one of [source, id])
    expect(run.marfa.byId(one).properties["account"]).toBe("primary");
  expect(JSON.stringify(run.marfa.problems.get("readwise"))).toContain(
    "primry",
  );
  run.marfa.edit(typed, { account: "primary" });
  await run.once();
  expect(run.vendor.sources[0]?.highlights).toHaveLength(2);
  expect(problems(run)).toEqual([]);
});

describe("a token Readwise refuses", () => {
  it("made no document, so one the person saves at the same address since is theirs, whatever becomes of the row", async () => {
    const run = await fixture(readerOn);
    await run.once();
    const url = "https://example.com/story";
    const { id } = run.marfa.insert(
      undefined,
      { title: "Story", url, reader_create: true, account: "primary" },
      "readwise.source",
    );
    run.vendor.fail("unauthorized", /^POST .*save/);
    await run.once();
    run.vendor.documents.set("theirs", {
      id: "theirs",
      category: "article",
      title: "Story",
      source_url: url,
      html_content: "<p>Story</p>",
    });
    run.marfa.trash(id);
    await run.once();
    run.marfa.purgeById(id);
    await run.once();
    expect(run.vendor.documents.has("theirs")).toBe(true);
    expect(run.marfa.row("primary:reader-document:theirs").state).toBe(
      "active",
    );
  });

  it.each(["unauthorized", "forbidden"] as const)(
    "may have made a highlight whose answer was lost before it was %s, so the bin names that one",
    async (refused) => {
      const run = await fixture();
      await run.once();
      const { id } = run.marfa.insert(
        undefined,
        { text: "a new one" },
        "readwise.highlight",
      );
      const source = run.marfa.insert(
        undefined,
        { title: "Letters" },
        "readwise.source",
      );
      run.marfa.drawEdge(id, source.id, "excerpt-of");
      run.vendor.fail("lost", /^POST/);
      await run.once();
      const made = () =>
        run.vendor.sources
          .flatMap(({ highlights }) => highlights)
          .filter(
            ({ text, is_deleted }) =>
              text === "a new one" && is_deleted !== true,
          );
      expect(made()).toHaveLength(1);
      run.vendor.fail(refused, /^POST/);
      await run.once();
      run.marfa.trash(id);
      await run.once();
      expect(problems(run)).toContain(`highlight-left:${id}`);
      await run.once();
      expect(made()).toHaveLength(1);
      expect(
        run.marfa.rows.filter(
          ({ properties }) => properties["text"] === "a new one",
        ),
      ).toHaveLength(2);
    },
  );

  it("stops the connector for the owner, and an edit goes once a token works, with no other edit", async () => {
    const run = await library({
      ...book,
      highlights: [{ id: 21, text: "Kindle passage", note: "Theirs" }],
    });
    await run.once();
    run.marfa.edit(run.marfa.row("primary:highlight:21").id, { note: "Mine" });
    run.vendor.fail("unauthorized", /^PATCH/);
    await expect(run.once()).rejects.toThrow(
      /^exit 4\n[^]*Readwise refused readwise_access_token\./,
    );
    await run.once();
    expect(run.vendor.sources[0]?.highlights[0]?.note).toBe("Mine");
  });
});

describe("a highlight another Marfa made", () => {
  const own = {
    ...book,
    user_book_id: 1,
    source: "marfa",
    highlights: [{ id: 11, text: "Made elsewhere" }],
  };
  const kindle = { ...book, highlights: [{ id: 21, text: "Theirs" }] };
  it.each([
    ["the one source it was made in", [own, kindle], "primary:source:2", 1],
    ["its own source, where none matches", [own], "primary:source:1", 1],
    [
      "its own source, where the author differs",
      [own, { ...kindle, author: "Another" }],
      "primary:source:1",
      2,
    ],
    [
      "its own source, where two match",
      [own, kindle, { ...kindle, user_book_id: 3, highlights: [] }],
      "primary:source:1",
      3,
    ],
  ])("comes in under %s", async (_, sources, expected, count) => {
    const run = await library(...sources);
    await run.once();
    await run.once();
    expect(run.rows("readwise.source")).toHaveLength(count);
    expect(under(run, run.marfa.row("primary:highlight:11").id)).toEqual([
      run.marfa.row(expected).id,
    ]);
    expect(problems(run)).toEqual([]);
  });
});

it("lets Reader's newer reading win over a change that was interrupted, and lets the rest of it go on", async () => {
  const run = await fixture({ readwise_reader: true }, true);
  const doc = run.vendor.documents.get("doc-1");
  if (doc === undefined) throw new Error("no document");
  doc.reading_progress = 0.1;
  doc.updated_at = "2026-09-01T00:00:00.000Z";
  await run.once();
  const { id } = run.marfa.row("primary:source:1");
  run.vendor.fail("down", /PATCH/);
  run.marfa.edit(id, {
    reader_reading_progress: 0.4,
    title: "Mine",
    author: "Mine too",
  });
  await run.once();
  Object.assign(doc, {
    reading_progress: 0.97,
    title: "Theirs",
    updated_at: new Date().toISOString(),
  });
  await run.once();
  expect(problems(run)).toEqual([`readwise:reader-kept:${id}`]);
  await run.once();
  expect(problems(run)).toEqual([]);
  expect(doc).toMatchObject({
    reading_progress: 0.97,
    title: "Theirs",
    author: "Mine too",
  });
  expect(run.marfa.byId(id).properties).toMatchObject({
    reader_reading_progress: 0.97,
    progress: "finished",
    title: "Mine",
    author: "Mine too",
  });
  run.marfa.edit(id, { title: "Mine again" });
  await run.once();
  expect(doc.title).toBe("Mine again");
});

describe("what Readwise held before Marfa made it, with a note that a person sets in Marfa meanwhile", () => {
  const old = "2020-01-01T00:00:00Z";
  const kept = { note: "Years old", updated_at: old };
  // The row is edited once its create has landed.
  const saved = async (
    run: Run,
    id: string,
    edit: Record<string, string>,
    held: { updated_at?: string },
  ): Promise<void> => {
    const { marfa, vendor, once } = run;
    marfa.advance(Date.now() - marfa.time);
    let isEdited = false;
    vendor.hooks.landed = async (line) => {
      if (line.startsWith("PATCH")) held.updated_at = new Date().toISOString();
      if (isEdited) return;
      isEdited = true;
      marfa.edit(id, edit);
      // The kit takes the vendor's times to be stated to the second.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
    };
    const said = new Set<string>();
    for (let runs = 0; runs < 3; runs++) {
      await once();
      for (const key of problems(run)) said.add(key);
    }
    // Which of the two is the later turns on when the last write landed.
    expect([...said].filter((key) => key.startsWith("conflict"))).toEqual([
      expect.stringMatching(new RegExp(`^conflict-(?:kept|lost):${id}$`)),
    ]);
  };

  it.each([
    ["a document in Reader", {}],
    ["a document in Reader that takes a title", { title: "Story" }],
  ])("says that both hold one, for %s", async (_, given) => {
    const run = await fixture(readerOn);
    await run.once();
    const url = "https://example.com/held";
    const { id } = run.marfa.insert(
      undefined,
      { url, reader_create: true, account: "primary", ...given },
      "readwise.source",
    );
    const document = {
      id: "held",
      category: "article",
      title: "Story once",
      source_url: url,
      notes: kept.note,
      updated_at: old,
      html_content: "<p>Story</p>",
    };
    run.vendor.documents.set("held", document);
    await saved(run, id, { notes: "Mine" }, document);
    expect(run.marfa.byId(id).properties["notes"]).toBe(document.notes);
  });

  it.each([
    ["a highlight", {}],
    ["a highlight that takes a color", { color: "blue" }],
  ])("says that both hold one, for %s", async (_, given) => {
    const run = await library({ ...book, highlights: [] });
    await run.once();
    const id = run.highlight(run.marfa.row("primary:source:2").id, "Passage");
    run.marfa.edit(id, given);
    const highlight = { id: 91, text: "Passage", ...kept };
    run.vendor.sources.push({
      ...book,
      user_book_id: 9,
      source: "marfa",
      highlights: [highlight],
    });
    await saved(run, id, { note: "Mine" }, highlight);
    expect(run.marfa.byId(id).properties["note"]).toBe(highlight.note);
  });

  it.each<[string, string[]]>([
    ["a passage in Reader", []],
    ["a passage in Reader that takes a tag", ["mine"]],
  ])("says that both hold one, for %s", async (_, tags) => {
    const run = await fixture(readerOn);
    await run.once();
    const { id } = run.marfa.insert(
      undefined,
      { text: "Passage", account: "primary" },
      "readwise.highlight",
    );
    run.marfa.drawEdge(id, run.marfa.row("primary:source:1").id, excerpt);
    run.marfa.setTags(id, tags);
    const passage = {
      id: "held",
      category: "highlight",
      parent_id: "doc-1",
      content: "Passage",
      notes: kept.note,
      updated_at: old,
    };
    run.vendor.documents.set("held", passage);
    await saved(run, id, { note: "Mine" }, passage);
    expect(run.marfa.byId(id).properties["note"]).toBe(passage.notes);
  });
});

it("says so where Readwise keeps one source for two made in Marfa, until a highlight gives the second its own", async () => {
  const run = await library();
  await run.once();
  const [first = "", second = ""] = ["First", "Second"].map((notes) => {
    const { id } = run.marfa.insert(
      undefined,
      { title: "Letters", author: "Seneca", notes },
      "readwise.source",
    );
    run.highlight(id, `${notes} passage`);
    return id;
  });
  await run.once();
  await run.once();
  expect(run.vendor.sources).toHaveLength(1);
  run.marfa.edit(second, { title: "Essays" });
  for (let runs = 0; runs < 2; runs++) {
    await run.once();
    expect(JSON.stringify(run.marfa.problems.get("readwise"))).toContain(
      "same title and author",
    );
  }
  expect(run.vendor.sources[0]?.title).toBe("Letters");
  run.highlight(second, "Third passage");
  await run.once();
  expect(run.vendor.sources.map(({ title }) => title)).toEqual([
    "Letters",
    "Essays",
  ]);
  run.marfa.edit(second, { title: "Late essays" });
  await run.once();
  await run.once();
  expect(run.vendor.sources.map(({ title }) => title)).toEqual([
    "Letters",
    "Late essays",
  ]);
  expect(problems(run)).toEqual([]);
  expect(
    run
      .rows("readwise.source")
      .map(({ id, properties: { title } }) => [id, title]),
  ).toEqual([
    [first, "Letters"],
    [second, "Late essays"],
  ]);
});

it.each([
  ["Reader already managed", readerOn],
  ["only the export had brought", {}],
])(
  "keeps what was done to a document %s while Reader was off, and never sends it",
  async (_, before) => {
    const { vendor, marfa, once } = await fixture();
    const document = vendor.documents.get("doc-1");
    if (document === undefined) throw new Error("no document");
    vendor.documents.set("doc-2", { ...document, id: "doc-2" });
    vendor.sources.push({
      user_book_id: 3,
      source: "reader",
      external_id: "doc-2",
      title: "Another",
      highlights: [],
    });
    await once(before);
    const row = marfa.row("primary:source:1").id;
    const another = marfa.row("primary:source:3").id;
    await once();
    marfa.edit(row, { title: "Mine" });
    marfa.setTags(row, ["mine"]);
    marfa.trash(another);
    marfa.purgeById(another);
    await once();
    document.title = "Reader title, changed";
    for (const source of vendor.sources)
      if (source.external_id === "doc-1") source.title = document.title;
    await once();
    expect(marfa.byId(row).properties["title"]).toBe("Mine");
    expect(marfa.problems.get("readwise") ?? {}).toEqual({});
    const on = { ...readerOn, readwise_reader_propagate_purge: true };
    await once(on);
    await once(on);
    expect(vendor.writes).toEqual([]);
    expect(marfa.byId(row).properties["title"]).toBe("Mine");
    expect(marfa.tags.get(row)).toEqual(["mine"]);
    marfa.edit(row, { author: "Mine too" });
    await once(on);
    expect(vendor.writes.map(({ body }) => body)).toEqual([
      { author: "Mine too" },
    ]);
  },
);

describe("a document edited in Marfa", () => {
  const documentOf = async () => {
    const run = await fixture(readerOn);
    await run.once();
    const { id } = run.marfa.row("primary:source:1");
    const inReader = () => run.vendor.documents.get("doc-1");
    return { run, id, inReader };
  };

  it.each([
    ["the bin", "trashed", "new"],
    ["the archive", "archived", "later"],
  ] as const)(
    "just after it came back from %s has the edit in Reader too",
    async (_, state, location) => {
      const { run, id, inReader } = await documentOf();
      run.marfa.transition(id, state);
      await run.once();
      run.marfa.transition(id, "active");
      run.marfa.edit(id, { title: "Mine" });
      for (let runs = 0; runs < 3; runs++) await run.once();
      expect(inReader()).toMatchObject({ title: "Mine", location });
      expect(run.marfa.byId(id).properties["title"]).toBe("Mine");
      expect(problems(run)).toEqual([]);
    },
  );

  it("just after it came back from the archive stays where Reader has moved it since", async () => {
    const { run, id, inReader } = await documentOf();
    run.marfa.transition(id, "archived");
    await run.once();
    Object.assign(inReader() ?? {}, { location: "shortlist" });
    run.marfa.transition(id, "active");
    run.marfa.edit(id, { title: "Mine" });
    await run.once();
    expect(inReader()).toMatchObject({ title: "Mine", location: "shortlist" });
  });

  it("is archived once Reader has deleted it, though Reader failed the edit before", async () => {
    const { run, id } = await documentOf();
    run.marfa.edit(id, { title: "Mine" });
    run.vendor.fail("down", /^PATCH/);
    await run.once();
    run.vendor.documents.clear();
    // One more, since a listing with nothing in it proves nothing gone.
    run.vendor.documents.set("doc-2", { id: "doc-2", category: "article" });
    const { state } = run.marfa.connectorState as {
      state: Record<string, object>;
    };
    // Has the next run read the whole of Reader.
    Reflect.deleteProperty(state["listing"] ?? {}, "fullAt");
    await run.once();
    expect(run.marfa.byId(id)).toMatchObject({
      state: "archived",
      properties: { title: "Mine" },
    });
  });
});
