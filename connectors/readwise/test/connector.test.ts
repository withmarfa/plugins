import { describe, expect, it } from "vitest";
import { connector } from "../src/definition.js";
import { fixture, readerOn } from "./support.js";

describe("with Reader off", () => {
  it("brings in the export's sources and highlights, and carries highlights back but no document", async () => {
    const { marfa, vendor, once, rows } = await fixture();
    await once();
    expect(
      rows("readwise.source")
        .map((row) => row.source_id)
        .sort(),
    ).toEqual(["primary:source:1", "primary:source:2"]);
    expect(
      rows("readwise.highlight")
        .map((row) => row.source_id)
        .sort(),
    ).toEqual(["primary:highlight:11", "primary:highlight:21"]);
    marfa.edit(marfa.row("primary:source:1").id, { title: "Marfa title" });
    marfa.edit(marfa.row("primary:highlight:11").id, { note: "Marfa note" });
    marfa.purge("primary:highlight:21");
    await once();
    expect(vendor.writes).toEqual([
      {
        method: "PATCH",
        path: "/v3/update/hi-1/",
        body: { notes: "Marfa note" },
      },
      { method: "DELETE", path: "/v2/highlights/21/", body: {} },
    ]);
    expect(marfa.row("primary:source:1").properties["title"]).toBe(
      "Export title",
    );
    expect(
      Object.keys(marfa.problems.get("readwise") ?? {}).filter(
        (key) => !key.startsWith("put-back:"),
      ),
    ).toEqual([]);
    expect(
      vendor.requests.filter((line) => line.includes("/v3/list/")),
    ).toEqual(["GET /v3/list/?id=hi-1", "GET /v3/list/?id=hi-1"]);
  });
});

describe("highlights written before the passage moved to text", () => {
  const picture =
    "![](https://readwise-assets.s3.amazonaws.com/media/picture.png)";
  function aged(
    marfa: Awaited<ReturnType<typeof fixture>>["marfa"],
    sourceId: string,
  ) {
    const row = marfa.row(sourceId);
    row.properties["title"] = "Old title from the passage";
    row.properties["body"] = String(row.properties["text"]);
  }

  it("writes a new highlight with text and no title or body", async () => {
    const { vendor, once, rows } = await fixture();
    const [book] = vendor.sources;
    book?.highlights.push({ id: 12, external_id: "k-12", text: picture });
    await once();
    for (const row of rows("readwise.highlight")) {
      expect(typeof row.properties["text"]).toBe("string");
      expect(row.properties).not.toHaveProperty("title");
      expect(row.properties).not.toHaveProperty("body");
    }
    expect(
      rows("readwise.highlight").map((row) => row.properties["text"]),
    ).toContain(picture);
  });

  it.each([
    ["off", {}],
    ["on", readerOn],
  ])(
    "rewrites an old-shape row on the next run, sends nothing, and keeps the passage, Reader %s",
    async (_, settings) => {
      const { marfa, vendor, once } = await fixture(settings);
      const [book] = vendor.sources;
      book?.highlights.push({ id: 12, external_id: "k-12", text: picture });
      await once();
      await once();
      for (const id of [
        "primary:highlight:11",
        "primary:highlight:21",
        "primary:highlight:12",
      ]) {
        aged(marfa, id);
      }
      const passages = [
        "primary:highlight:11",
        "primary:highlight:21",
        "primary:highlight:12",
      ].map((id) => marfa.row(id).properties["text"]);
      await once();
      for (const id of [
        "primary:highlight:11",
        "primary:highlight:21",
        "primary:highlight:12",
      ]) {
        expect(marfa.row(id).properties).not.toHaveProperty("title");
        expect(marfa.row(id).properties).not.toHaveProperty("body");
      }
      expect(
        [
          "primary:highlight:11",
          "primary:highlight:21",
          "primary:highlight:12",
        ].map((id) => marfa.row(id).properties["text"]),
      ).toEqual(passages);
      expect(marfa.row("primary:highlight:12").properties["text"]).toBe(
        picture,
      );
      expect(vendor.writes).toEqual([]);
      expect(
        Object.keys(marfa.problems.get("readwise") ?? {}).filter(
          (key) => !key.startsWith("put-back:"),
        ),
      ).toEqual([]);
    },
  );

  it("rewrites the other old rows when one highlight cannot be written", async () => {
    const { marfa, vendor, once } = await fixture();
    await once();
    aged(marfa, "primary:highlight:11");
    aged(marfa, "primary:highlight:21");
    vendor.sources[0]?.highlights.push({
      id: 12,
      external_id: "k-12",
      text: picture,
    });
    marfa.entryRefusals.set("primary:highlight:12", {
      status: 400,
      code: "invalid_properties",
      message: "refused for the test",
    });
    await once();
    for (const id of ["primary:highlight:11", "primary:highlight:21"]) {
      expect(marfa.row(id).properties).not.toHaveProperty("body");
      expect(marfa.row(id).properties).not.toHaveProperty("title");
    }
    expect(() => marfa.row("primary:highlight:12")).toThrow();
    expect(vendor.writes).toEqual([]);
  });

  it("still carries a person's edit to a managed highlight's note, and keeps an edit to text without sending it", async () => {
    const { marfa, vendor, once } = await fixture(readerOn);
    await once();
    await once();
    aged(marfa, "primary:highlight:11");
    marfa.edit(marfa.row("primary:highlight:11").id, {
      text: "Rewritten in Marfa",
      note: "Marfa note",
    });
    await once();
    expect(vendor.writes).toEqual([
      {
        method: "PATCH",
        path: "/v3/update/hi-1/",
        body: { notes: "Marfa note" },
      },
    ]);
    expect(vendor.documents.get("hi-1")?.content).toBe("Reader passage");
    await once();
    const row = marfa.row("primary:highlight:11");
    expect(row.properties["text"]).toBe("Rewritten in Marfa");
    expect(row.properties["readwise_text"]).toBe("Export passage");
    expect(row.properties).not.toHaveProperty("body");
  });
});

describe("highlights as the earlier release wrote them", () => {
  const markdown = "**Bold** opening\n\nSecond paragraph";
  const plain = "Bold opening Second paragraph";
  const whole = `Opening line\n\n${"x".repeat(100_001)}`;
  const placeholder = "Complete text is preserved in the attached text file.";
  const longBody = "Complete passage is preserved in the attached text file.";

  async function earlier(incremental = false, reset = true) {
    const found = await fixture({ ...readerOn }, incremental);
    const { marfa, vendor, once } = found;
    const [book] = vendor.sources;
    const first = book?.highlights[0];
    if (first === undefined) throw new Error("fixture highlight missing");
    first.text = markdown;
    book?.highlights.push({
      id: 13,
      external_id: "hi-big",
      text: whole.slice(0, 8_191),
    });
    const reader = vendor.documents.get("hi-1");
    if (reader === undefined) throw new Error("fixture highlight missing");
    reader.content = plain;
    vendor.documents.set("hi-big", {
      id: "hi-big",
      category: "highlight",
      parent_id: "doc-1",
      content: whole,
    });
    vendor.documents.set("doc-r", {
      id: "doc-r",
      category: "article",
      title: "Only in Reader",
      location: "new",
      updated_at: "2020-01-01T00:00:00Z",
    });
    vendor.documents.set("hi-r", {
      id: "hi-r",
      category: "highlight",
      parent_id: "doc-r",
      content: "Reader-only passage",
      updated_at: "2020-01-01T00:00:00Z",
    });
    await once();
    await once();
    const before = {
      files: marfa.row("primary:highlight:13").properties["reader_text_files"],
      fileRows: marfa.rows.filter((row) => row.type === "readwise.file").length,
    };
    const old = (sourceId: string, changes: Record<string, unknown>) =>
      Object.assign(marfa.row(sourceId).properties, changes);
    old("primary:highlight:11", {
      readwise_text: markdown,
      title: "Bold opening",
      body: markdown,
    });
    old("primary:highlight:13", {
      text: placeholder,
      readwise_text: whole.slice(0, 8_191),
      title: "Opening line",
      body: longBody,
    });
    old("primary:reader-highlight:hi-r", {
      title: "Reader-only passage",
      body: "Reader-only passage",
    });
    const state = marfa.connectorState?.["state"] as {
      export: { shape: string };
      listing: { fingerprint: string };
    };
    state.export.shape = "earlier release";
    if (reset) state.listing.fingerprint = "earlier release";
    return { ...found, before };
  }

  it("rewrites each to the new shape on the next run, losing no passage and sending nothing", async () => {
    const { marfa, vendor, once, before } = await earlier();
    expect(before.files).toHaveLength(1);
    await once();
    for (const id of [
      "primary:highlight:11",
      "primary:highlight:13",
      "primary:reader-highlight:hi-r",
    ]) {
      expect(marfa.row(id).properties).not.toHaveProperty("title");
      expect(marfa.row(id).properties).not.toHaveProperty("body");
    }
    expect(marfa.row("primary:highlight:11").properties["text"]).toBe(markdown);
    expect(marfa.row("primary:highlight:13").properties["text"]).toBe(
      placeholder,
    );
    expect(
      marfa.row("primary:highlight:13").properties["reader_text_files"],
    ).toEqual(before.files);
    expect(
      marfa.rows.filter((row) => row.type === "readwise.file"),
    ).toHaveLength(before.fileRows);
    expect(marfa.row("primary:reader-highlight:hi-r").properties["text"]).toBe(
      "Reader-only passage",
    );
    expect(vendor.writes).toEqual([]);
    expect(
      Object.keys(marfa.problems.get("readwise") ?? {}).filter(
        (key) => !key.startsWith("put-back:"),
      ),
    ).toEqual([]);
  });

  it("rewrites a Reader-only highlight on the next run, though Reader lists only what changed", async () => {
    const { marfa, once } = await earlier(true);
    await once();
    expect(
      marfa.row("primary:reader-highlight:hi-r").properties,
    ).not.toHaveProperty("title");
    expect(
      marfa.row("primary:reader-highlight:hi-r").properties,
    ).not.toHaveProperty("body");
  });

  it("leaves a Reader-only highlight to the next full walk when the type has not changed", async () => {
    const { marfa, once } = await earlier(true, false);
    await once();
    expect(
      marfa.row("primary:reader-highlight:hi-r").properties,
    ).toHaveProperty("title");
  });
});

describe("with Reader on", () => {
  const adopted = async (settings: Record<string, unknown> = {}) => {
    const found = await fixture({ ...readerOn, ...settings });
    await found.once();
    await found.once();
    return found;
  };

  it("keeps a Reader document and its export entry as one item", async () => {
    const { rows } = await adopted();
    const sources = rows("readwise.source");
    expect(sources).toHaveLength(2);
    const document = sources.find(
      (row) => row.properties["reader_id"] === "doc-1",
    );
    expect(document?.source_id).toBe("primary:source:1");
    expect(document?.properties["canonical_key"]).toBe(
      "primary:reader-document:doc-1",
    );
    const highlights = rows("readwise.highlight");
    expect(highlights).toHaveLength(2);
    const passage = highlights.find(
      (row) => row.properties["reader_id"] === "hi-1",
    );
    expect(passage?.source_id).toBe("primary:highlight:11");
    expect(passage?.properties["text"]).toBe("Export passage");
    expect(passage?.properties["readwise_text"]).toBe("Export passage");
  });

  it("sends nothing when it takes over a row archived while Reader was off", async () => {
    const { marfa, vendor, once } = await fixture();
    await once();
    marfa.transition(marfa.row("primary:source:1").id, "archived");
    await once();
    await once(readerOn);
    await once(readerOn);
    expect(marfa.row("primary:source:1").properties["reader_id"]).toBe("doc-1");
    expect(marfa.row("primary:source:1").state).toBe("archived");
    expect(vendor.writes).toEqual([]);
  });

  it("keeps what was changed in Marfa before it takes a row over, and sends what Readwise takes", async () => {
    const { marfa, vendor, once } = await fixture();
    const [book] = vendor.sources;
    if (book === undefined) throw new Error("fixture source missing");
    book.document_note = "Export note";
    await once();
    marfa.edit(marfa.row("primary:source:1").id, {
      title: "Marfa title",
      notes: null,
    });
    marfa.edit(marfa.row("primary:highlight:11").id, { note: "Marfa note" });
    marfa.setTags(marfa.row("primary:highlight:11").id, ["marfa"]);
    marfa.edit(marfa.row("primary:source:2").id, { title: "Marfa book" });
    await once(readerOn);
    await once(readerOn);
    const source = marfa.row("primary:source:1");
    expect(source.properties["reader_id"]).toBe("doc-1");
    expect(source.properties["title"]).toBe("Marfa title");
    expect(source.properties["notes"]).toBeUndefined();
    const passage = marfa.row("primary:highlight:11");
    expect(passage.properties["reader_id"]).toBe("hi-1");
    expect(passage.properties["note"]).toBe("Marfa note");
    expect(marfa.tags.get(passage.id)).toEqual(["marfa"]);
    expect(vendor.writes).toEqual([
      {
        method: "PATCH",
        path: "/v3/update/hi-1/",
        body: { notes: "Marfa note" },
      },
      {
        method: "PATCH",
        path: "/v2/books/2/",
        body: { title_override: "Marfa book" },
      },
      { method: "PATCH", path: "/v3/update/hi-1/", body: { tags: ["marfa"] } },
    ]);
    expect(marfa.row("primary:source:2").properties["title"]).toBe(
      "Marfa book",
    );
  });

  it.each([
    ["off", { readwise_reader: false }],
    ["inbound only", { readwise_reader_inbound_only: true }],
  ])(
    "keeps an unanswered Reader write while Reader is %s, and sends it once Reader may be written",
    async (_, paused) => {
      const { marfa, vendor, once } = await adopted();
      marfa.edit(marfa.row("primary:source:1").id, { title: "Marfa title" });
      vendor.uncertain();
      await once().catch(() => undefined);
      expect(vendor.writes).toHaveLength(1);
      const document = vendor.documents.get("doc-1");
      if (document === undefined) throw new Error("fixture document missing");
      document.title = "Reader title";
      vendor.sources.push({
        user_book_id: 3,
        source: "kindle",
        external_id: "book-3",
        title: "Later book",
        highlights: [],
      });
      await once(paused);
      expect(marfa.row("primary:source:3").properties["title"]).toBe(
        "Later book",
      );
      expect(marfa.row("primary:source:1").properties["title"]).toBe(
        "Marfa title",
      );
      expect(vendor.writes).toHaveLength(1);
      expect(Object.keys(marfa.problems.get("readwise") ?? {})).toContain(
        `outbound-pending:${marfa.row("primary:source:1").id}`,
      );
      await once();
      await once();
      expect(vendor.writes.map((write) => write.body)).toEqual([
        { title: "Marfa title" },
        { title: "Marfa title" },
      ]);
      expect(vendor.documents.get("doc-1")?.title).toBe("Marfa title");
      expect(
        Object.keys(marfa.problems.get("readwise") ?? {}).filter((key) =>
          key.startsWith("outbound-pending:"),
        ),
      ).toEqual([]);
    },
  );

  it.each([
    [
      "off and nothing is sent",
      {
        readwise_reader: false,
        readwise_reader_inbound_only: true,
      },
    ],
    ["on and nothing is sent", { readwise_reader_inbound_only: true }],
  ])(
    "says a lost save is why nothing imports while Reader is %s, and settles it once Reader is back",
    async (_, paused) => {
      const { marfa, vendor, once } = await adopted();
      const made = marfa.insert(
        undefined,
        {
          account: "primary",
          title: "Made in Marfa",
          url: "https://example.com/made",
          reader_create: true,
        },
        "readwise.source",
        "person",
      );
      vendor.uncertain();
      await once().catch(() => undefined);
      const saves = () =>
        vendor.writes.filter((write) => write.path === "/v3/save/");
      expect(saves()).toHaveLength(1);
      vendor.sources.push({
        user_book_id: 3,
        source: "kindle",
        external_id: "book-3",
        title: "Later book",
        highlights: [],
      });
      const written = vendor.writes.length;
      const failure = await once(paused).then(
        () => undefined,
        (error: unknown) => String((error as { stderr?: unknown }).stderr),
      );
      expect(failure).toContain("was sent to Readwise but not confirmed");
      expect(failure).toContain("send changes to Readwise again");
      expect(failure).not.toContain("row-refused");
      expect(vendor.writes).toHaveLength(written);
      expect(() => marfa.row("primary:source:3")).toThrow();
      expect(Object.keys(marfa.problems.get("readwise") ?? {})).toContain(
        "readwise:create-unconfirmed",
      );
      await once();
      await once();
      expect(saves()).toHaveLength(1);
      expect(marfa.byId(made.id).properties["canonical_key"]).toBe(
        "primary:reader-document:created",
      );
      expect(marfa.row("primary:source:3").properties["title"]).toBe(
        "Later book",
      );
    },
  );

  it("carries a supported edit back to Reader and leaves an unsupported one", async () => {
    const { marfa, vendor, once } = await adopted();
    marfa.edit(marfa.row("primary:source:1").id, { title: "Marfa title" });
    marfa.edit(marfa.row("primary:highlight:11").id, { text: "Rewritten" });
    await once();
    expect(vendor.writes).toEqual([
      {
        method: "PATCH",
        path: "/v3/update/doc-1/",
        body: { title: "Marfa title" },
      },
    ]);
    expect(vendor.documents.get("hi-1")?.content).toBe("Reader passage");
  });

  it("takes Reader's values when it takes over a row, and carries a later clear", async () => {
    const { marfa, vendor, once } = await fixture();
    vendor.documents.set("hi-1", {
      ...vendor.documents.get("hi-1"),
      id: "hi-1",
      category: "highlight",
      tags: { retained: { name: "retained" } },
    });
    await once();
    await once(readerOn);
    await once(readerOn);
    const passage = marfa.row("primary:highlight:11");
    expect(marfa.tags.get(passage.id)).toEqual(["retained"]);
    marfa.edit(passage.id, { note: "" });
    marfa.setTags(passage.id, []);
    await once(readerOn);
    expect(vendor.writes).toEqual([
      {
        method: "PATCH",
        path: "/v3/update/hi-1/",
        body: { notes: "" },
      },
      { method: "PATCH", path: "/v3/update/hi-1/", body: { tags: [] } },
    ]);
  });

  it("carries an edit to a row only the export holds, and archives nothing at Readwise", async () => {
    const { marfa, vendor, once } = await adopted();
    marfa.edit(marfa.row("primary:highlight:21").id, {
      note: "Marfa note",
      text: "Marfa text",
    });
    marfa.edit(marfa.row("primary:source:2").id, {
      title: "Marfa title",
      description: "Marfa summary",
    });
    marfa.transition(marfa.row("primary:source:2").id, "archived");
    marfa.transition(marfa.row("primary:highlight:21").id, "archived");
    await once();
    await once();
    expect(
      [...vendor.writes].sort((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([
      {
        method: "PATCH",
        path: "/v2/books/2/",
        body: { title_override: "Marfa title" },
      },
      {
        method: "PATCH",
        path: "/v2/highlights/21/",
        body: { note: "Marfa note", text: "Marfa text" },
      },
    ]);
    const highlight = marfa.row("primary:highlight:21");
    expect(highlight.properties).toMatchObject({
      note: "Marfa note",
      text: "Marfa text",
      readwise_replaced: [expect.stringMatching(/^text:/)],
    });
    // No API takes a summary, so the export puts its own back.
    expect(
      marfa.row("primary:source:2").properties["description"],
    ).toBeUndefined();
    expect(Object.keys(marfa.problems.get("readwise") ?? {})).toEqual([]);
  });

  it("deletes a highlight in the bin from Reader, and a purged document only when the setting allows it", async () => {
    for (const allowed of [false, true]) {
      const { marfa, vendor, once } = await adopted({
        readwise_reader_propagate_purge: allowed,
      });
      marfa.transition(marfa.row("primary:highlight:11").id, "trashed");
      await once();
      expect(vendor.writes).toMatchObject([
        { method: "DELETE", path: "/v3/delete/hi-1/" },
      ]);
      marfa.purge("primary:highlight:11");
      marfa.purge("primary:source:1");
      await once();
      expect(vendor.writes).toHaveLength(allowed ? 2 : 1);
      expect(vendor.documents.has("doc-1")).toBe(!allowed);
    }
  });
});

describe("what goes back to Readwise", () => {
  const values = (settings: Record<string, unknown>) =>
    ({
      readwise_account: "primary",
      readwise_access_token: "token",
      ...settings,
    }) as Parameters<NonNullable<ReturnType<typeof connector>["carries"]>>[0];

  it("is sources and highlights, Reader on or off, unless nothing may be sent", () => {
    const carries = connector().carries;
    for (const reader of [true, false]) {
      expect(carries?.(values({ readwise_reader: reader }))).toEqual([
        "readwise.source",
        "readwise.highlight",
      ]);
      expect(
        carries?.(
          values({
            readwise_reader: reader,
            readwise_reader_inbound_only: true,
          }),
        ),
      ).toEqual([]);
    }
  });
});
