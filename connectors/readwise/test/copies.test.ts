import { describe, expect, it } from "vitest";
import { fixture, readerOn } from "./support.js";

type Run = Awaited<ReturnType<typeof fixture>>;

const passage = "Export passage";
const address = "https://read.readwise.io/read/hi-1";
const long = "2026-01-01T00:00:00Z";

/** The library once Marfa has read it, each thing in it older than any change a test makes. */
async function library(
  settings: Record<string, unknown>,
  prepare?: (run: Run) => void,
): Promise<Run> {
  const run = await fixture(settings, true);
  for (const source of run.vendor.sources)
    for (const one of source.highlights)
      Object.assign(one, { created_at: long, updated_at: long });
  for (const one of run.vendor.documents.values())
    Object.assign(one, { created_at: long, updated_at: long });
  prepare?.(run);
  await run.once();
  await run.once();
  return run;
}

/** Everything at the service: the Highlights IDs, then the Reader IDs. */
const standing = ({ vendor }: Run) => [
  ...vendor.sources.flatMap(({ highlights }) =>
    highlights.filter((one) => one.is_deleted !== true).map(({ id }) => id),
  ),
  ...vendor.documents.keys(),
];
const deletes = ({ vendor }: Run) =>
  vendor.writes
    .filter(({ method }) => method === "DELETE")
    .map(({ path }) => path);
const problems = ({ marfa }: Run) =>
  Object.keys(marfa.problems.get("readwise") ?? {});

/** Marks what a copy made as read by now, so that the next export leaves it out as the service's would. */
const settle = async (run: Run) => {
  await run.once();
  for (const source of run.vendor.sources)
    for (const one of source.highlights) one.updated_at = long;
  await run.once();
};

const leave = {
  trashed: (run: Run, id: string) => run.marfa.transition(id, "trashed"),
  purged: (run: Run, id: string) => {
    run.marfa.purgeById(id);
  },
};
const ways = ["trashed", "purged"] as const;

const highlights = [
  ["a Reader highlight, Reader on", readerOn, "hi-1", "/v3/delete/hi-1/"],
  ["a Reader highlight, Reader off", {}, "hi-1", "/v3/delete/hi-1/"],
  ["a Kindle highlight", {}, "k-21", "/v2/highlights/21/"],
] as const;

function rowOf(run: Run, external: string, type = "readwise.highlight") {
  const row = run
    .rows(type)
    .find(({ properties }) => properties["external_id"] === external);
  if (row === undefined) throw new Error("no row");
  return row;
}

const untag = (run: Run, id: string) => run.marfa.tags.set(id, []);

describe.each(highlights)("a copy of %s", (_, settings, external, deleted) => {
  describe.each(ways)("that is %s", (way) => {
    it.each([1, 2])("leaves the original as it was, of %i", async (count) => {
      const run = await library(settings);
      const { id } = rowOf(run, external);
      const before = standing(run);
      const copies = Array.from({ length: count }, (__, at) =>
        run.marfa.conflictedCopy(
          id,
          { note: `From my phone ${String(at)}` },
          { note: "From my Mac" },
        ),
      );
      await run.once();
      for (const copy of copies) untag(run, copy.id);
      await settle(run);
      for (const copy of copies) leave[way](run, copy.id);
      await run.once();
      await run.once();
      expect(standing(run)).toEqual(before);
      expect(run.marfa.byId(id)).toMatchObject({
        state: "active",
        properties: { note: "From my Mac" },
      });
      expect(problems(run)).toEqual([]);

      // The same path takes the original once it is the original that goes.
      leave[way](run, id);
      await run.once();
      expect(deletes(run)).toContain(deleted);
      expect(standing(run)).not.toContain(external);
    });

    it.each([
      ["with its tag on", () => undefined],
      ["before a run saw its tag come off", untag],
    ])("leaves the original as it was, %s", async (__, tagged) => {
      const run = await library(settings);
      const { id } = rowOf(run, external);
      const before = standing(run);
      const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
      await run.once();
      tagged(run, copy.id);
      leave[way](run, copy.id);
      await run.once();
      expect(run.vendor.writes).toEqual([]);
      expect(standing(run)).toEqual(before);
      expect(run.marfa.byId(id).state).toBe("active");
    });

    // With one of the two notes empty, the note says nothing of whose highlight it is.
    it.each([
      ["the copy's", "", "From my Mac"],
      ["the original's", "From my phone", ""],
    ])(
      "leaves the original as it was where %s note is empty",
      async (__, losing, winning) => {
        const run = await library(settings);
        const { id } = rowOf(run, external);
        const before = standing(run);
        const link = run.marfa.byId(id).properties["canonical_key"];
        const copies = [1, 2].map(() =>
          run.marfa.conflictedCopy(id, { note: losing }, { note: winning }),
        );
        await run.once();
        for (const copy of copies) untag(run, copy.id);
        await settle(run);
        for (const copy of copies)
          run.marfa.edit(copy.id, { note: "On the copy" });
        await settle(run);
        const theirs = run.vendor.sources
          .flatMap((source) => source.highlights)
          .find((one) => one.external_id === external);
        expect(theirs?.note ?? "").toBe(winning);
        for (const copy of copies) leave[way](run, copy.id);
        await run.once();
        await run.once();
        expect(standing(run)).toEqual(before);
        expect(run.marfa.byId(id)).toMatchObject({
          state: "active",
          properties: { canonical_key: link },
        });
        expect(problems(run)).toEqual([]);
      },
    );
  });

  it("goes from the bin and back without touching the original", async () => {
    const run = await library(settings);
    const { id } = rowOf(run, external);
    const copies = [1, 2].map((at) =>
      run.marfa.conflictedCopy(id, { note: `Mine ${String(at)}` }),
    );
    for (const copy of copies) untag(run, copy.id);
    await settle(run);
    const before = standing(run).length;
    for (const copy of copies) run.marfa.trash(copy.id);
    await run.once();
    for (const copy of copies) run.marfa.restore(copy.id);
    await settle(run);
    for (const copy of copies) run.marfa.edit(copy.id, { note: "Edited" });
    await settle(run);
    expect(deletes(run)).not.toContain(deleted);
    expect(standing(run)).toHaveLength(before);
    expect(standing(run)).toContain(external === "k-21" ? 21 : "hi-1");
    expect(run.marfa.byId(id).state).toBe("active");
    const original = run.vendor.sources
      .flatMap((source) => source.highlights)
      .find((one) => one.external_id === external);
    expect(original?.note).not.toBe("Edited");
  });
});

it.each([
  ["its answer is lost", "lost"],
  ["Readwise is down", "down"],
  ["Readwise is throttled", "throttled"],
] as const)(
  "a copy binned after a create where %s leaves the original",
  async (_, how) => {
    for (const [, settings, external, deleted] of highlights) {
      const run = await library(settings);
      const { id } = rowOf(run, external);
      const before = standing(run);
      const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
      untag(run, copy.id);
      run.vendor.fail(how, /^POST /);
      await run.once().catch(() => undefined);
      run.marfa.trash(copy.id);
      await run.once().catch(() => undefined);
      expect(deletes(run)).not.toContain(deleted);
      expect(standing(run)).toEqual(before);
      expect(run.marfa.byId(id).state).toBe("active");
    }
  },
);

it("a copy whose run was killed as Readwise made it takes only that one along", async () => {
  const run = await library({});
  const { id } = rowOf(run, "k-21");
  const before = standing(run);
  const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
  untag(run, copy.id);
  await run.killed("Readwise", () =>
    run.vendor.writes.some(({ method }) => method === "POST"),
  );
  expect(standing(run)).toHaveLength(before.length + 1);
  run.marfa.trash(copy.id);
  await run.once();
  expect(standing(run)).toEqual(before);
});

describe("a highlight kind on another type", () => {
  type Fields = Record<string, { from: string }>;
  const from = (...names: string[]): Fields =>
    Object.fromEntries(names.map((name) => [name, { from: name }]));

  function quotes(run: Run, fields: Fields, link?: string) {
    run.marfa.types.set("my.quote", {
      id: "my.quote",
      ...(link !== undefined && { link_field: link }),
      fields: Object.fromEntries(
        Object.keys(fields).map((name) => [name, { type: "string" }]),
      ),
    });
    run.marfa.mapping.version = 1;
    run.marfa.mapping.kinds["highlight"] = {
      enabled: true,
      target_type: "my.quote",
      tier: "feed",
      fields,
    };
    run.marfa.saveMapping();
  }
  const rowIn = (run: Run) => {
    const row = run
      .rows("my.quote")
      .find(({ properties }) => properties["text"] === passage);
    if (row === undefined) throw new Error("no row");
    return row;
  };

  const shapes: [string, Fields, string?][] = [
    ["no place for an ID", from("text", "note")],
    [
      "a place for the IDs",
      from("text", "note", "readwise_id", "external_id", "readwise_source"),
    ],
    [
      "a place for the IDs, not for where it is from",
      from("text", "note", "readwise_id", "external_id"),
    ],
    [
      "a place for where it is from, not for its IDs",
      from("text", "note", "readwise_source"),
    ],
    ["a place for the link", from("text", "note", "canonical_key")],
    [
      "the link as its own",
      from("text", "note", "readwise_id", "canonical_key"),
      "canonical_key",
    ],
    ["a place for the address", from("text", "note", "url")],
  ];

  describe.each(shapes)("with %s", (_, fields, link) => {
    it.each([
      ["trashed", "on", readerOn],
      ["purged", "on", readerOn],
      ["trashed", "off", {}],
      ["purged", "off", {}],
    ] as const)(
      "keeps the original when its two copies are %s, Reader %s",
      async (way, __, settings) => {
        const run = await library(settings, (one) => {
          Object.assign(one.vendor.sources[0]?.highlights[0] ?? {}, {
            url: address,
          });
          quotes(one, fields, link);
        });
        const { id } = rowIn(run);
        const before = standing(run);
        const copies = [1, 2].map((at) =>
          run.marfa.conflictedCopy(id, { note: `Mine ${String(at)}` }),
        );
        await run.once();
        for (const copy of copies) untag(run, copy.id);
        await settle(run);
        for (const copy of copies) leave[way](run, copy.id);
        await run.once();
        await run.once();
        expect(standing(run)).toEqual(before);
        expect(run.marfa.byId(id).state).toBe("active");

        // Marfa knows the original by its link alone, and deletes it by that.
        leave[way](run, id);
        await run.once();
        expect(standing(run)).not.toContain("hi-1");
      },
    );
  });
});

it.each(ways)(
  "a row made by hand with a highlight's IDs is %s alone",
  async (way) => {
    const run = await library({});
    const before = standing(run);
    const { properties } = rowOf(run, "k-21");
    const { id } = run.marfa.insert(
      undefined,
      Object.fromEntries(
        Object.entries(properties).filter(([key]) => key !== "canonical_key"),
      ),
      "readwise.highlight",
    );
    await run.once();
    expect(problems(run)).toEqual([`change-refused:${id}`]);
    leave[way](run, id);
    await run.once();
    expect(run.vendor.writes).toEqual([]);
    expect(standing(run)).toEqual(before);
  },
);

it("the color of a copy that Reader made waits for that one's own ID", async () => {
  const run = await library(readerOn, ({ vendor }) => {
    Object.assign(vendor.sources[0]?.highlights[0] ?? {}, {
      text: "Reader passage",
    });
  });
  const { id } = rowOf(run, "hi-1");
  const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
  run.marfa.edit(copy.id, { text: "Retained" });
  untag(run, copy.id);
  run.vendor.readerReaches(false);
  await run.once();
  run.marfa.edit(copy.id, { color: "blue" });
  await run.once();
  const colors = () =>
    run.vendor.sources[0]?.highlights.map(({ color }) => color);
  expect(colors()).toEqual([undefined]);
  run.vendor.readerReaches(true);
  await run.once();
  await run.once();
  expect(colors()).toEqual([undefined, "blue"]);
});

it("an edit to a copy of a source stays with the copy", async () => {
  const run = await library({});
  const { id } = rowOf(run, "book-2", "readwise.source");
  const copy = run.marfa.conflictedCopy(id, { title: "Mine" });
  untag(run, copy.id);
  await run.once();
  run.marfa.edit(copy.id, { title: "Mine again" });
  await run.once();
  expect(run.vendor.writes).toEqual([]);
  expect(run.marfa.byId(id).properties["title"]).toBe("Book");
  expect(run.marfa.byId(copy.id).properties["title"]).toBe("Mine again");

  run.marfa.edit(id, { title: "Renamed" });
  await run.once();
  expect(run.vendor.writes).toEqual([
    {
      method: "PATCH",
      path: "/v2/books/2/",
      body: { title_override: "Renamed" },
    },
  ]);
});
