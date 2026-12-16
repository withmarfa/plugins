import { describe, expect, it } from "vitest";
import { fixture } from "./support.js";

type Run = Awaited<ReturnType<typeof fixture>>;

const book = {
  user_book_id: 2,
  source: "kindle",
  title: "Book",
  author: "A. Writer",
  category: "books",
};
const excerpt = "excerpt-of";

/** Only these sources at Readwise, and nothing in Marfa. */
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
    await run.once();
    const [own] = run.vendor.sources.filter((one) => one.source === "marfa");
    expect(own?.highlights).toMatchObject([
      { text: "Kindle passage", note: "Mine" },
    ]);
    const [row] = run.rows("readwise.highlight");
    expect(run.rows("readwise.highlight")).toHaveLength(1);
    expect(row).toMatchObject({
      id,
      state: "active",
      properties: {
        canonical_key: `primary:highlight:${String(own?.highlights[0]?.id)}`,
      },
    });
    expect(under(run, id)).toEqual([run.marfa.row("primary:source:2").id]);
    expect(posted(run)).toBe(1);
    expect(problems(run)).toEqual([]);
  });
});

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
