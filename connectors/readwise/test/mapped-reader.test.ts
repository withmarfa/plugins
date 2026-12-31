import { describe, expect, it } from "vitest";
import { fixture, readerOn } from "./support.js";

type Made = Awaited<ReturnType<typeof fixture>>;

const targets = {
  "core.media.article": { title: "string", author: "string" },
  "core.bookmark": { title: "string", description: "string", url: "string" },
  "core.highlight": { text: "string", note: "string", color: "string" },
} as const;

function map(
  { marfa }: Made,
  kind: "source" | "highlight",
  target: keyof typeof targets,
) {
  marfa.types.set(target, {
    id: target,
    fields: Object.fromEntries(
      Object.entries(targets[target]).map(([name, type]) => [name, { type }]),
    ),
  });
  marfa.mapping.version += 1;
  marfa.mapping.kinds[kind] = {
    enabled: true,
    target_type: target,
    tier: "feed",
  };
  marfa.saveMapping();
}

const linked = (made: Made, link: string) =>
  made.marfa.rows.filter(
    ({ properties }) => properties["canonical_key"] === link,
  );
const only = (made: Made, link: string) => {
  const [row, ...more] = linked(made, link);
  if (row === undefined || more.length > 0) throw new Error(`not one ${link}`);
  return row;
};
const problems = ({ marfa }: Made) =>
  [...marfa.problems.values()]
    .flatMap((held) => Object.keys(held))
    .filter((key) => !key.startsWith("mapping-connection:"));

const document = "primary:reader-document:doc-1";
const highlight = "primary:reader-highlight:hi-1";

describe.each([
  ["core.media.article", "readwise.highlight"],
  ["core.bookmark", "readwise.highlight"],
  ["core.media.article", "core.highlight"],
  ["core.bookmark", "core.highlight"],
] as const)(
  "with Reader on, sources on %s and highlights on %s",
  (on, marks) => {
    const mapped = async (settings: Record<string, unknown> = readerOn) => {
      const made = await fixture(settings);
      map(made, "source", on);
      if (marks !== "readwise.highlight") map(made, "highlight", marks);
      return made;
    };

    it("keeps running, and carries an edit to a document and its highlight to Reader", async () => {
      const made = await mapped();
      await made.once();
      await made.once();
      await made.once();
      expect(made.rows(on)).toHaveLength(2);
      expect(made.rows(marks)).toHaveLength(2);
      expect(problems(made)).toEqual([]);

      const text = only(made, highlight).properties["text"];
      made.marfa.edit(only(made, document).id, { title: "Mine" });
      made.marfa.edit(only(made, highlight).id, { note: "My note" });
      await made.once();
      await made.once();
      expect(made.vendor.documents.get("doc-1")?.title).toBe("Mine");
      expect(made.vendor.documents.get("hi-1")?.notes).toBe("My note");
      expect(only(made, document).properties["title"]).toBe("Mine");
      expect(only(made, highlight).properties).toMatchObject({
        note: "My note",
        text,
      });
      expect(made.rows(on)).toHaveLength(2);
      expect(problems(made)).toEqual([]);
    });

    it("finds the rows made before Reader was turned on, and keeps them once it is off again", async () => {
      const made = await mapped({});
      await made.once();
      const before = [...made.rows(on), ...made.rows(marks)].map(
        ({ id }) => id,
      );
      await made.once(readerOn);
      await made.once(readerOn);
      expect(before).toContain(only(made, document).id);
      expect(before).toContain(only(made, highlight).id);

      const read = made.vendor.documents.get("doc-1");
      if (read === undefined) throw new Error("no document");
      read.title = "Retitled in Reader";
      const writes = made.vendor.writes.length;
      await made.once();
      expect(only(made, document).properties["title"]).toBe(
        "Retitled in Reader",
      );
      made.marfa.edit(only(made, document).id, { title: "Mine" });
      await made.once();
      await made.once();
      expect(only(made, document).properties["title"]).toBe("Mine");
      expect(made.vendor.writes).toHaveLength(writes);
      expect(
        [...made.rows(on), ...made.rows(marks)].map(({ id }) => id),
      ).toEqual(before);
      expect(problems(made)).toEqual([]);
    });

    it("archives a document and its highlight that Reader deleted", async () => {
      const made = await mapped();
      await made.once();
      made.vendor.sources.shift();
      made.vendor.documents.clear();
      // Another setting for what is listed has Reader read whole again.
      await made.once({ readwise_reader_include_feed: true });
      expect(only(made, document).state).toBe("archived");
      expect(only(made, highlight).state).toBe("archived");
    });
  },
);

describe("with Reader on and sources on another type", () => {
  const mapped = async () => {
    const made = await fixture(readerOn);
    map(made, "source", "core.media.article");
    return made;
  };

  it("starts again from what a refused export left behind", async () => {
    const made = await mapped();
    await made.once();
    const state = made.marfa.connectorState?.["state"] as {
      export: Record<string, unknown> & { completed: string };
    };
    state.export["walk"] = {
      lower: state.export.completed,
      start: new Date().toISOString(),
      cursor: null,
      seen: [],
      full: false,
    };
    const [held] = made.marfa.problems.values();
    if (held === undefined) throw new Error("no conditions");
    held["held-key:primary:source:1"] = "not written";
    made.marfa.edit(only(made, document).id, { title: "Mine" });
    await made.once();
    expect(problems(made)).toEqual([]);
    expect(made.vendor.documents.get("doc-1")?.title).toBe("Mine");
    expect(made.rows("core.media.article")).toHaveLength(2);
  });

  it("still refuses an entry whose key another item holds", async () => {
    const first = await mapped();
    await first.once();
    const other = structuredClone(only(first, "primary:source:2"));
    // Each scripted server numbers its rows from one.
    other.id = "0190a000-0000-7000-8000-00000000ffff";
    other.properties["canonical_key"] = "primary:source:77";
    const made = await mapped();
    made.marfa.rows.push(other);
    await made.once();
    expect(problems(made)).toEqual(
      expect.arrayContaining([
        "held-key:primary:source:2",
        "readwise:progress-held",
      ]),
    );
    expect(only(made, "primary:source:77").id).toBe(other.id);
    expect(linked(made, "primary:source:2")).toEqual([]);
  });

  it("keeps a document's long text under the document's own key", async () => {
    const made = await mapped();
    const read = made.vendor.documents.get("doc-1");
    if (read === undefined) throw new Error("no document");
    Object.assign(read, { summary: "Long ".repeat(25_000) });
    await made.once();
    await made.once();
    const keys = made
      .rows("readwise.file")
      .map(({ properties }) => String(properties["canonical_key"]))
      .filter((key) => key.includes(":text:"));
    expect(keys).not.toEqual([]);
    for (const key of keys)
      expect(key.startsWith(`${document}:text:`)).toBe(true);
  });

  it("sends the color of a mapped highlight Reader listed before the export", async () => {
    const made = await mapped();
    map(made, "highlight", "core.highlight");
    const exported = made.vendor.sources.shift();
    if (exported === undefined) throw new Error("no source");
    await made.once();
    made.vendor.sources.push(exported);
    await made.once();
    made.marfa.edit(only(made, highlight).id, { color: "blue" });
    await made.once();
    expect(exported.highlights[0]?.color).toBe("blue");
  });

  it.each([true, false])(
    "takes a passage Readwise already holds, once Reader is off again, with an item of its own=%s",
    async (imported) => {
      const made = await fixture(readerOn, true);
      map(made, "source", "core.media.article");
      await made.once();
      const off = { readwise_reader: false };
      const old = "2026-01-01T00:00:00.000Z";
      made.vendor.documents.set("hi-3", {
        id: "hi-3",
        category: "highlight",
        parent_id: "doc-1",
        content: "Third passage",
        updated_at: old,
      });
      const [source] = made.vendor.sources;
      if (source === undefined) throw new Error("no source");
      const exported = {
        id: 13,
        external_id: "hi-3",
        text: "Third passage",
        color: "yellow",
        ...(!imported && { updated_at: old }),
      };
      source.highlights.push(exported);
      if (imported) await made.once(off);
      const { id } = made.marfa.insert(
        undefined,
        { text: "Third passage", account: "primary", color: "blue" },
        "readwise.highlight",
      );
      made.marfa.drawEdge(id, only(made, document).id, "excerpt-of");
      await made.once(off);
      await made.once(off);
      const link = made.marfa.byId(id).properties["canonical_key"];
      if (imported) {
        expect(only(made, "primary:highlight:13").id).not.toBe(id);
        expect(link).toBeUndefined();
        expect(problems(made)).toEqual([`change-refused:${id}`]);
      } else {
        expect(link).toBe("primary:reader-highlight:hi-3");
        expect(exported.color).toBe("blue");
        expect(problems(made)).toEqual([]);
      }
    },
  );
});

it("brings back neither a document nor a highlight deleted for good, with both on another type", async () => {
  const made = await fixture(readerOn, true);
  map(made, "source", "core.media.article");
  map(made, "highlight", "core.highlight");
  const { marfa, vendor } = made;
  // The export then says nothing new of either.
  for (const one of [
    ...vendor.sources,
    ...vendor.sources.flatMap(({ highlights }) => highlights),
  ])
    one.updated_at = "2026-10-01T00:00:00.000Z";
  await made.once();
  // The export is read whole again, now that the rows are there.
  const state = marfa.connectorState?.["state"] as {
    identities: { start: string };
  };
  state.identities.start = "2026-10-01T00:00:00.000Z";
  await made.once();
  // The highlight goes first, on its own: purging the document would take it.
  for (const link of [highlight, document])
    marfa.purgeById(only(made, link).id);
  for (const id of ["doc-1", "hi-1"])
    Object.assign(vendor.documents.get(id) ?? {}, {
      updated_at: new Date().toISOString(),
    });
  for (let at = 0; at < 3; at++) {
    await made.once();
    expect([...linked(made, document), ...linked(made, highlight)]).toEqual([]);
  }
  expect(vendor.documents.has("doc-1")).toBe(true);
});

it("doesn't bring back a document deleted for good once the export first has it, with sources on another type", async () => {
  const made = await fixture(readerOn, true);
  map(made, "source", "core.media.article");
  const { marfa, vendor } = made;
  const [source] = vendor.sources.splice(0, 1);
  if (source === undefined) throw new Error("no source");
  await made.once();
  marfa.purgeById(only(made, document).id);
  vendor.sources.push(source);
  await made.once();
  await made.once();
  expect(
    made
      .rows("core.media.article")
      .map(({ properties }) => properties["title"]),
  ).toEqual(["Book"]);
  // The highlight went with its document: not made again, and still at Reader.
  expect(linked(made, highlight)).toEqual([]);
  expect(vendor.documents.has("hi-1")).toBe(true);
});

it("saves each document's files once with files on Marfa's own file type, and again once the document changes", async () => {
  const made = await fixture(readerOn);
  const { marfa, vendor } = made;
  marfa.types.set("core.file", {
    id: "core.file",
    fields: {
      title: { type: "string" },
      blob_ref: { type: "string" },
      mime_type: { type: "string" },
    },
  });
  marfa.mapping.version += 1;
  marfa.mapping.kinds["file"] = {
    enabled: true,
    target_type: "core.file",
    tier: "feed",
  };
  marfa.saveMapping();
  const files = () =>
    made
      .rows("core.file")
      .map(({ properties, version }) => [
        properties["canonical_key"],
        properties["blob_ref"],
        version,
      ]);
  await made.once();
  await made.once();
  const [html, manifest, ...more] = files().sort();
  expect(html?.[0]).toBe(`${document}:content:html`);
  expect(manifest?.[0]).toBe(`${document}:content:manifest`);
  expect(more).toEqual([]);
  await made.once();
  expect(files().sort()).toEqual([html, manifest]);
  expect(problems(made)).toEqual([]);

  const read = vendor.documents.get("doc-1");
  if (read === undefined) throw new Error("no document");
  read.html_content = "<p>Rewritten</p>";
  read.updated_at = new Date().toISOString();
  await made.once();
  await made.once();
  const after = files().sort();
  expect(after.map(([key]) => key)).toEqual([html?.[0], manifest?.[0]]);
  expect(after[0]?.[1]).not.toBe(html?.[1]);
  await made.once({ readwise_account: "other" }).catch(() => undefined);
  expect(files().sort()).toEqual(after);
});

const progressWords = [
  { value: "planned", group: "not_started" },
  { value: "started", group: "in_progress" },
  { value: "finished", group: "completed" },
  { value: "abandoned", group: "canceled" },
];

describe("the progress of a document on another type", () => {
  const reading = async (
    category: string,
    fraction: number,
    fields: Record<string, { from: string }> = {
      title: { from: "title" },
      progress: { from: "progress" },
    },
  ) => {
    const made = await fixture(readerOn);
    const progress = { type: "status", status_values: progressWords };
    // The parent of readwise.source, which gives it the status.
    made.marfa.types.set("core.media", {
      id: "core.media",
      fields: { progress },
    });
    made.marfa.types.set("core.media.article", {
      id: "core.media.article",
      fields: {
        title: { type: "string" },
        progress,
        read: { type: "number" },
      },
    });
    made.marfa.mapping.version += 1;
    made.marfa.mapping.kinds["source"] = {
      enabled: true,
      target_type: "core.media.article",
      tier: "feed",
      fields,
    };
    made.marfa.saveMapping();
    const read = made.vendor.documents.get("doc-1");
    if (read === undefined) throw new Error("no document");
    Object.assign(read, { category, reading_progress: fraction });
    await made.once();
    return { made, read, row: () => only(made, document) };
  };

  it("follows Reader as someone reads", async () => {
    const { made, read, row } = await reading("article", 0.3);
    expect(row().properties["progress"]).toBe("started");
    read.reading_progress = 0.97;
    await made.once();
    expect(row().properties["progress"]).toBe("finished");
    read.reading_progress = 0;
    await made.once();
    expect(row().properties["progress"]).toBeUndefined();
    expect(problems(made)).toEqual([]);
  });

  it.each([
    ["finished", 0.3, 1],
    ["planned", 0.3, 0],
  ])("sends %s set in Marfa to Reader once", async (progress, from, to) => {
    const { made, read, row } = await reading("article", from);
    made.marfa.edit(row().id, { progress });
    for (let run = 0; run < 3; run++) await made.once();
    expect(read.reading_progress).toBe(to);
    expect(row().properties["progress"]).toBe(progress);
    expect(made.vendor.writes).toHaveLength(1);
    expect(problems(made)).toEqual([]);
  });

  it("leaves a word Reader has none for until the document is read on, with Reader turned off and on between", async () => {
    const { made, read, row } = await reading("article", 0.3);
    made.marfa.edit(row().id, { progress: "abandoned" });
    read.title = "Retitled in Reader";
    for (const readwise_reader of [true, true, false, true])
      await made.once({ readwise_reader });
    expect(row().properties).toMatchObject({
      title: "Retitled in Reader",
      progress: "abandoned",
    });
    expect(made.vendor.writes).toEqual([]);
    read.reading_progress = 0.97;
    await made.once();
    expect(row().properties["progress"]).toBe("finished");
  });

  it("keeps a word set before the connector noted what Reader last said, until the document is read on", async () => {
    const { made, read, row } = await reading("article", 0.3);
    for (const { record } of made.marfa.agreements.values()) {
      const beside = record["beside"] as Record<string, unknown> | undefined;
      if (beside !== undefined) delete record["beside"];
    }
    made.marfa.edit(row().id, { progress: "abandoned" });
    await made.once();
    await made.once();
    expect(row().properties["progress"]).toBe("abandoned");
    read.reading_progress = 0.97;
    await made.once();
    expect(row().properties["progress"]).toBe("finished");
  });

  it("follows Reader again once the kind is back on its own type, however long the document's text is", async () => {
    const { made, read, row } = await reading("article", 0.3);
    const { mapping } = made.marfa;
    Object.assign(read, { summary: "Long ".repeat(2_000) });
    await made.once();
    mapping.kinds["source"] = { enabled: true };
    made.marfa.saveMapping();
    const { version } = mapping;
    mapping.rewrites = [
      {
        number: version,
        version,
        kinds: ["source"],
        requested_at: "2026-09-25T09:00:00.000Z",
      },
    ];
    await made.once();
    await made.once();
    expect(row().type).toBe("readwise.source");
    read.reading_progress = 0.97;
    await made.once();
    expect(row().properties["progress"]).toBe("finished");
    made.marfa.edit(row().id, { progress: "planned" });
    await made.once();
    expect(read.reading_progress).toBe(0);
  });

  it("never sends a PDF's, and takes Reader's once it moves", async () => {
    const { made, read, row } = await reading("pdf", 0.3, {
      title: { from: "title" },
      read: { from: "reader_reading_progress" },
    });
    made.marfa.edit(row().id, { read: 0.8, title: "Mine" });
    await made.once();
    made.marfa.edit(row().id, { read: 0.9 });
    await made.once();
    await made.once();
    expect(read).toMatchObject({ reading_progress: 0.3, title: "Mine" });
    expect(row().properties).toMatchObject({ read: 0.9, title: "Mine" });
    read.reading_progress = 0.5;
    await made.once();
    expect(row().properties["read"]).toBe(0.5);
    expect(problems(made)).toEqual([]);
  });
});

describe("what only the export says of highlights on core.highlight", () => {
  const setUp = async () => {
    const made = await fixture(readerOn, true);
    map(made, "highlight", "core.highlight");
    const old = "2026-01-01T00:00:00.000Z";
    for (const source of made.vendor.sources) {
      source.updated_at = old;
      for (const one of source.highlights) one.updated_at = old;
    }
    for (const read of made.vendor.documents.values()) read.updated_at = old;
    const [source] = made.vendor.sources;
    const [exported] = source?.highlights ?? [];
    const read = made.vendor.documents.get("hi-1");
    if (!source || !exported || !read) throw new Error("none");
    exported.color = "yellow";
    exported.text = "**Reader** passage";
    await made.once();
    return {
      made,
      exported,
      held: () => only(made, highlight).properties,
      run: async (readwise_reader: boolean) => {
        read.updated_at = new Date().toISOString();
        await made.once({ readwise_reader });
      },
      /** The next export lists the highlight again. */
      list: () => {
        source.updated_at = exported.updated_at = new Date().toISOString();
      },
    };
  };

  it.each([true, false])(
    "stays while the export lists no change, and follows it once it does, with Reader on=%s",
    async (reader) => {
      const { made, exported, held, run, list } = await setUp();
      await run(reader);
      await run(reader);
      expect(held()).toMatchObject({
        text: "**Reader** passage",
        color: "yellow",
      });
      made.marfa.edit(only(made, highlight).id, { color: "blue" });
      await run(reader);
      expect(exported.color).toBe("blue");
      await run(reader);
      expect(held()["color"]).toBe("blue");
      exported.color = "green";
      list();
      await run(reader);
      expect(held()["color"]).toBe("green");
      await run(reader);
      exported.color = "";
      list();
      await run(reader);
      expect(held()["color"]).toBeUndefined();
      expect(problems(made)).toEqual([]);
    },
  );

  it.each([true, false])(
    "gives way to a passage edited in Marfa, with Reader on=%s",
    async (reader) => {
      const { made, held, run, list } = await setUp();
      await run(reader);
      made.marfa.edit(only(made, highlight).id, { text: "*Reader* passage" });
      await run(reader);
      await run(reader);
      list();
      await run(reader);
      await run(reader);
      expect(held()["text"]).toBe("*Reader* passage");
      expect(problems(made)).toEqual([]);
    },
  );
});

it("keeps running with Reader off while a mapped highlight Marfa refused waits for the export", async () => {
  const made = await fixture(readerOn);
  map(made, "highlight", "core.highlight");
  const source = made.vendor.sources.shift();
  const [exported] = source?.highlights ?? [];
  if (!source || !exported) throw new Error("no source");
  // Reader names the row first, so the entry that waits carries Reader's ID.
  await made.once();
  made.vendor.sources.push(source);
  exported.color = "yellow";
  const { id } = only(made, highlight);
  made.marfa.refuseWhere(
    `PATCH /items/${id}`,
    () => true,
    400,
    "invalid_properties",
  );
  await made.once();
  expect(problems(made)).toHaveLength(1);
  made.marfa.stopRefusing();
  const off = { readwise_reader: false };
  await made.once(off);
  exported.color = "green";
  source.updated_at = exported.updated_at = new Date().toISOString();
  await made.once(off);
  expect(only(made, highlight).properties["color"]).toBe("green");
  expect(problems(made)).toEqual([]);
});

it.each(["core.media.article", undefined] as const)(
  "purges no document the connector never read, with sources on %s",
  async (target) => {
    const made = await fixture({
      ...readerOn,
      readwise_reader_propagate_purge: true,
    });
    if (target !== undefined) map(made, "source", target);
    for (const id of ["doc-8", "doc-9"])
      made.vendor.documents.set(id, {
        id,
        category: "article",
        title: "In the feed",
        location: "feed",
      });
    const linked = [
      made.marfa.insert(
        undefined,
        { title: "By hand", canonical_key: "primary:reader-document:doc-9" },
        target ?? "readwise.source",
      ),
      made.marfa.insert(
        "post-1",
        { title: "A post", canonical_key: "primary:reader-document:doc-8" },
        target ?? "readwise.source",
        "rss",
      ),
    ];
    await made.once();
    await made.once();
    const read = only(made, document).id;
    for (const { id } of linked) made.marfa.purgeById(id);
    await made.once();
    await made.once();
    expect(made.vendor.documents.has("doc-9")).toBe(true);
    expect(made.vendor.documents.has("doc-8")).toBe(true);
    expect(problems(made)).toEqual([]);
    made.marfa.purgeById(read);
    await made.once();
    expect(made.vendor.documents.has("doc-1")).toBe(false);
  },
);
