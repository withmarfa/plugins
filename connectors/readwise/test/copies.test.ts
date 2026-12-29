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

/** The export gives the Reader highlight in Reader's own words, as it does most. */
const alike = ({ vendor }: Run) => {
  Object.assign(vendor.sources[0]?.highlights[0] ?? {}, {
    text: "Reader passage",
  });
};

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
    for (const [, settings, external] of highlights) {
      const run = await library(settings);
      const { id } = rowOf(run, external);
      const before = standing(run);
      const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
      untag(run, copy.id);
      run.vendor.fail(how, /^POST /);
      await run.once().catch(() => undefined);
      run.marfa.trash(copy.id);
      await run.once().catch(() => undefined);
      expect(deletes(run)).toEqual([]);
      expect(standing(run)).toEqual(expect.arrayContaining(before));
      expect(run.marfa.byId(id).state).toBe("active");
    }
  },
);

it("a copy binned after its run was killed as Readwise made it leaves that one, which comes in", async () => {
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
  await run.once();
  const [made] = standing(run).filter((one) => !before.includes(one));
  expect(standing(run)).toHaveLength(before.length + 1);
  const rows = run.marfa.rows.filter(
    ({ properties }) => properties["readwise_id"] === String(made),
  );
  expect(rows.map(({ state }) => state)).toEqual(["active"]);
  expect(run.marfa.byId(id).state).toBe("active");
});

describe("a highlight kind on another type", () => {
  type Fields = Record<string, { from: string }>;
  const from = (...names: string[]): Fields =>
    Object.fromEntries(names.map((name) => [name, { from: name }]));

  function quotes(run: Run, fields: Fields, link?: string, id = "my.quote") {
    run.marfa.types.set(id, {
      id,
      ...(link !== undefined && { link_field: link }),
      fields: Object.fromEntries(
        Object.keys(fields).map((name) => [name, { type: "string" }]),
      ),
    });
    run.marfa.mapping.version += 1;
    run.marfa.mapping.kinds["highlight"] = {
      enabled: true,
      target_type: id,
      tier: "feed",
      fields,
    };
    run.marfa.saveMapping();
  }
  const rowIn = (run: Run, text = passage) => {
    const row = run
      .rows("my.quote")
      .find(({ properties }) => properties["text"] === text);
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

  it("colors a copy's own highlight, not the original's whose IDs it holds, once Reader is off", async () => {
    const run = await library({}, (one) => {
      alike(one);
      quotes(
        one,
        from("text", "color", "readwise_id", "external_id", "readwise_source"),
      );
    });
    await run.once(readerOn);
    const { id } = rowIn(run, "Reader passage");
    const copy = run.marfa.conflictedCopy(id, { text: "Retained" });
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

    it.each([
      ["the copy's", "on", readerOn, "", "From my Mac"],
      ["the copy's", "off", {}, "", "From my Mac"],
      ["the original's", "on", readerOn, "From my phone", ""],
      ["the original's", "off", {}, "From my phone", ""],
    ] as const)(
      "keeps the original its own where %s note is empty, Reader %s",
      async (__, ___, settings, losing, winning) => {
        const run = await library(settings, (one) => {
          alike(one);
          quotes(one, fields, link);
        });
        const { id } = rowIn(run, "Reader passage");
        const copy = run.marfa.conflictedCopy(
          id,
          { note: losing },
          { note: winning },
        );
        await run.once();
        untag(run, copy.id);
        await run.once();
        run.marfa.edit(copy.id, { note: "On the copy" });
        await run.once();
        expect(run.vendor.documents.get("hi-1")?.notes).toBe(winning);
        run.marfa.trash(copy.id);
        await run.once();
        expect(standing(run)).toContain("hi-1");

        run.marfa.edit(id, { note: "On the original" });
        await run.once();
        expect(run.vendor.documents.get("hi-1")?.notes).toBe("On the original");
      },
    );
  });

  describe("mapped onto a third type, its rows left behind", () => {
    const passage = "Reader passage";
    const inReader = ({ vendor }: Run) => {
      const [source] = vendor.sources;
      return source?.highlights.splice(0) ?? [];
    };

    it.each([
      ["the export made, Reader on", readerOn, readerOn, false, false],
      ["the export made, Reader on since", {}, readerOn, false, false],
      ["Reader's listing made", readerOn, readerOn, true, false],
      ["Reader's listing made, Reader off since", readerOn, {}, true, false],
      ["whose highlight has a new ID since", {}, {}, false, true],
    ] as const)(
      "gets no second row for one that %s",
      async (_, before, after, isListedFirst, isRenamed) => {
        const run = await fixture(before, true);
        alike(run);
        quotes(run, from("text", "note"));
        const later = isListedFirst ? inReader(run) : [];
        await run.once();
        run.vendor.sources[0]?.highlights.push(...later);
        await run.once();
        const { id } = rowIn(run, passage);
        quotes(run, from("text", "note", "color"), undefined, "my.clipping");
        if (isRenamed) rename(run);
        await run.once(after);
        await run.once(after);
        expect(run.rows("my.clipping")).toEqual([]);
        expect(problems(run)).toContain("mapping-former:highlight");

        // One marked since has no row there to wait for.
        const at = new Date().toISOString();
        run.vendor.sources[0]?.highlights.push({
          id: 13,
          external_id: "hi-3",
          text: "Marked since",
          highlighted_at: at,
          updated_at: at,
        });
        await run.once(after);
        expect(run.rows("my.clipping")).toMatchObject([
          { properties: { text: "Marked since" } },
        ]);

        const { version } = run.marfa.mapping;
        run.marfa.mapping.rewrites = [
          { number: 1, version, kinds: ["highlight"], requested_at: at },
        ];
        await run.once(after);
        await run.once(after);
        const texts = run
          .rows("my.clipping")
          .map(({ properties }) => properties["text"]);
        expect(texts.sort()).toEqual([
          "Kindle passage",
          "Marked since",
          passage,
        ]);
        expect(run.marfa.byId(id).type).toBe("my.clipping");
      },
    );
  });
});

it.each([
  ["in Reader's words, Reader on", readerOn, alike],
  ["in Reader's words, Reader off", {}, alike],
  ["in the export's words, Reader on", readerOn, () => undefined],
])(
  "a copy refused %s, becomes the other passage its text is cut to",
  async (_, settings, prepare) => {
    const run = await library(settings, (one) => {
      prepare(one);
      Object.assign(one.vendor.documents.get("doc-1") ?? {}, {
        html_content: "<p>Reader passage</p>",
      });
    });
    const { id } = rowOf(run, "hi-1");
    const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
    untag(run, copy.id);
    await run.once();
    expect(problems(run)).toEqual([`change-refused:${copy.id}`]);
    run.marfa.edit(copy.id, { text: "passage" });
    await run.once();
    await run.once();
    expect([...run.vendor.documents.values()]).toMatchObject([
      { id: "doc-1" },
      { id: "hi-1", content: "Reader passage", notes: "Note" },
      { content: "passage", notes: "From my phone" },
    ]);
    expect(problems(run)).toEqual([]);
    run.marfa.trash(copy.id);
    await run.once();
    expect([...run.vendor.documents.keys()]).toEqual(["doc-1", "hi-1"]);
  },
);

describe("a copy whose create Reader answered with the original", () => {
  /** The copy refused, then its original deleted in Reader and the same words marked there again. */
  async function marked(settings: Record<string, unknown>) {
    const run = await library(settings, alike);
    const { id } = rowOf(run, "hi-1");
    const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
    untag(run, copy.id);
    await run.once();
    expect(problems(run)).toEqual([`change-refused:${copy.id}`]);
    const at = new Date().toISOString();
    const again = { note: "Second", created_at: at, updated_at: at };
    run.vendor.documents.delete("hi-1");
    Object.assign(run.vendor.sources[0]?.highlights[0] ?? {}, {
      is_deleted: true,
      updated_at: at,
    });
    run.vendor.documents.set("hi-2", {
      id: "hi-2",
      category: "highlight",
      parent_id: "doc-1",
      content: "Reader passage",
      ...again,
    });
    run.vendor.sources[0]?.highlights.push({
      id: 12,
      external_id: "hi-2",
      text: "Reader passage",
      ...again,
    });
    return { run, copy };
  }

  describe.each([
    ["on", readerOn],
    ["off", {}],
  ])("Reader %s", (_, settings) => {
    it.each([
      ["before a run read it", 0],
      ["after a run read it", 2],
    ])(
      "made nothing, so its purge leaves one marked since, %s",
      async (__, runs) => {
        const { run, copy } = await marked(settings);
        for (let at = 0; at < runs; at += 1) await run.once();
        run.marfa.trash(copy.id);
        run.marfa.purgeById(copy.id);
        await run.once();
        await run.once();
        expect(deletes(run)).toEqual([]);
        expect(run.vendor.documents.has("hi-2")).toBe(true);
        expect(problems(run).join()).not.toContain("unreachable");
      },
    );
  });

  it("leaves the original where the run was killed before it kept the answer", async () => {
    const run = await library(readerOn, alike);
    const { id } = rowOf(run, "hi-1");
    const before = standing(run);
    const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
    untag(run, copy.id);
    const isSent = () =>
      run.vendor.writes.some(({ method }) => method === "POST");
    await run.killed("Marfa", isSent);
    run.marfa.trash(copy.id);
    await run.once();
    await run.once();
    expect(standing(run)).toEqual(before);
    expect(problems(run).join()).not.toContain("unreachable");
  });

  // Reader's clock can be ahead of this machine's, so the original can seem to be made since.
  it.each([
    ["trashed", "a minute ago", -60_000],
    ["purged", "a minute ago", -60_000],
    ["trashed", "by a clock ahead", 60_000],
    ["purged", "by a clock ahead", 60_000],
  ] as const)(
    "leaves the original where its answer was lost and it is %s, made %s",
    async (way, __, offset) => {
      const run = await library(readerOn, (one) => {
        alike(one);
        const at = new Date(Date.now() + offset).toISOString();
        const made = { created_at: at, updated_at: at };
        Object.assign(one.vendor.documents.get("hi-1") ?? {}, made);
        Object.assign(one.vendor.sources[0]?.highlights[0] ?? {}, made);
      });
      const { id } = rowOf(run, "hi-1");
      const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
      untag(run, copy.id);
      run.vendor.fail("lost", /^POST /);
      await run.once();
      leave[way](run, copy.id);
      await run.once();
      await run.once();
      expect(deletes(run)).toEqual([]);
      expect(standing(run)).toContain("hi-1");
      expect(problems(run)).toEqual([]);
    },
  );
});

/** Readwise gives the Reader highlight a second Highlights ID. */
function rename({ vendor }: Run) {
  const [source] = vendor.sources;
  const [first] = source?.highlights ?? [];
  if (source === undefined || first === undefined) throw new Error("none");
  const at = { updated_at: new Date().toISOString() };
  source.highlights.push({ ...first, id: 12, ...at });
  Object.assign(first, { is_deleted: true, ...at });
}

it.each([
  ["on", readerOn, readerOn, "primary:highlight:11"],
  ["off", {}, {}, "primary:reader-highlight:hi-1"],
  ["turned on then", {}, readerOn, "primary:reader-highlight:hi-1"],
])(
  "the original follows Readwise again once a copy linked to it is purged with sending off, Reader %s",
  async (_, before, after, link) => {
    const run = await library(
      { ...before, readwise_reader_inbound_only: true },
      alike,
    );
    const { id } = rowOf(run, "hi-1");
    const agreed = run.marfa.agreements.get(id);
    if (agreed === undefined) throw new Error("no agreement");
    // As earlier releases could leave a copy.
    const copy = run.marfa.conflictedCopy(id, { note: "From my phone" });
    copy.properties["canonical_key"] = link;
    run.marfa.agreements.set(copy.id, structuredClone(agreed));
    const change = async (note: string, reader: Record<string, unknown>) => {
      const theirs = { updated_at: new Date().toISOString() };
      Object.assign(run.vendor.sources[0]?.highlights[0] ?? {}, theirs, {
        note,
      });
      Object.assign(run.vendor.documents.get("hi-1") ?? {}, theirs, {
        notes: note,
      });
      await run.once(reader);
      await run.once(reader);
    };
    await change("First", before);
    expect(problems(run)).toContain("readwise:coexistence:1");
    run.marfa.purgeById(copy.id);
    for (const note of ["Second", "Third", "Fourth"]) {
      await change(note, after);
      expect(run.marfa.byId(id).properties["note"]).toBe(note);
      expect(problems(run)).toEqual([]);
    }
  },
);

describe("a highlight that Readwise has given a second ID, before a run read it", () => {
  async function renamed() {
    const run = await library({}, alike);
    const { id } = rowOf(run, "hi-1");
    rename(run);
    const copy = run.marfa.conflictedCopy(
      id,
      { note: "" },
      { note: "From my Mac" },
    );
    untag(run, copy.id);
    await run.once();
    return { run, id, copy };
  }

  it("stays the original's, not a copy's", async () => {
    const { run, copy } = await renamed();
    expect(run.marfa.byId(copy.id).properties["canonical_key"]).toBeUndefined();
    run.marfa.edit(copy.id, { note: "On the copy" });
    await run.once();
    expect(run.vendor.documents.get("hi-1")?.notes).toBe("From my Mac");
    run.marfa.trash(copy.id);
    await run.once();
    expect(run.vendor.documents.has("hi-1")).toBe(true);
  });

  it("takes the person's own edit to the original", async () => {
    const { run, id } = await renamed();
    run.marfa.edit(id, { note: "On the original" });
    await run.once();
    expect(run.vendor.documents.get("hi-1")?.notes).toBe("On the original");
    expect(problems(run).join()).not.toContain(id);
  });

  it.each(ways)("goes once the original is %s", async (way) => {
    const { run, id } = await renamed();
    leave[way](run, id);
    await run.once();
    expect(deletes(run)).toEqual(["/v3/delete/hi-1/"]);
  });
});

it.each(["Keep mine", "Take the source's copy"])(
  "a Reader highlight with a second Highlights ID stays one item, with %s",
  async (choice) => {
    const run = await library({ readwise_returned_highlights: choice }, alike);
    const { id } = rowOf(run, "hi-1");
    rename(run);
    await run.once();
    await run.once();
    const held = run
      .rows("readwise.highlight")
      .filter(({ properties }) => properties["external_id"] === "hi-1");
    expect(held).toMatchObject([
      {
        id,
        state: "active",
        properties: { canonical_key: "primary:highlight:12" },
      },
    ]);
    run.marfa.trash(id);
    await run.once();
    expect(deletes(run)).toEqual(["/v3/delete/hi-1/"]);
  },
);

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
  const run = await library(readerOn, alike);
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
