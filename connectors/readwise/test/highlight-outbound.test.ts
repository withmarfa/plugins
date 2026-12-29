import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Refused,
  Unreachable,
  type Change,
  type Item,
} from "@withmarfa/connector";
import type { Fault } from "../../../scripts/proof/readwise-vendor.js";
import {
  carrying,
  changeOf,
  pastTheLimit,
  rowOf,
  type Carrying,
} from "./carrying.js";

let run: Carrying;
const reader = { readwise_reader: true };

async function start(env: Record<string, unknown> = {}): Promise<void> {
  run = await carrying(env);
  const { sources, documents } = run.vendor;
  sources.push(
    {
      user_book_id: 1,
      source: "reader",
      external_id: "doc-1",
      title: "Article",
      source_url: "https://example.com/article",
      highlights: [
        { id: 11, external_id: "hi-1", text: "Reader passage", note: "Note" },
      ],
    },
    {
      user_book_id: 2,
      source: "kindle",
      title: "A Book",
      author: "Author",
      highlights: [
        {
          id: 21,
          text: "Kindle passage",
          note: "Note",
          tags: [{ id: 1, name: "old" }],
        },
      ],
    },
  );
  documents.set("doc-1", {
    id: "doc-1",
    category: "article",
    title: "Article",
    html_content: "<p>Reader passage, then a new passage of it</p>",
  });
  documents.set("hi-1", {
    id: "hi-1",
    category: "highlight",
    parent_id: "doc-1",
    content: "Reader passage",
    notes: "Note",
    tags: { old: { name: "old" } },
  });
}
beforeEach(() => start());
afterEach(async () => {
  vi.useRealTimers();
  await run.vendor.close();
});

const book = rowOf("source", {
  canonical_key: "primary:source:2",
  readwise_id: "2",
  readwise_source: "kindle",
  title: "A Book",
  author: "Author",
  category: "books",
});
const article = rowOf("source", {
  canonical_key: "primary:reader-document:doc-1",
  reader_managed: true,
  reader_id: "doc-1",
  readwise_id: "1",
  readwise_source: "reader",
  title: "Article",
  url: "https://example.com/article",
  category: "article",
});
const rows: Record<string, (more?: Record<string, unknown>) => Item> = {
  kindle: (more) =>
    rowOf(
      "highlight",
      {
        canonical_key: "primary:highlight:21",
        readwise_id: "21",
        readwise_source_id: "2",
        readwise_source: "kindle",
        text: "Kindle passage",
        note: "Note",
        ...more,
      },
      { source_id: "primary:highlight:21" },
    ),
  reader: (more) =>
    rowOf(
      "highlight",
      {
        canonical_key: "primary:reader-highlight:hi-1",
        reader_managed: true,
        reader_id: "hi-1",
        reader_parent_id: "doc-1",
        readwise_id: "11",
        readwise_source_id: "1",
        readwise_source: "reader",
        text: "Reader passage",
        note: "Note",
        ...more,
      },
      { source_id: "primary:highlight:11" },
    ),
  exported: (more) =>
    rowOf(
      "highlight",
      {
        canonical_key: "primary:highlight:11",
        external_id: "hi-1",
        readwise_id: "11",
        readwise_source_id: "1",
        readwise_source: "reader",
        text: "Reader passage",
        note: "Note",
        ...more,
      },
      { source_id: "primary:highlight:11" },
    ),
};
const row = (of: string, more?: Record<string, unknown>): Item => {
  const make = rows[of];
  if (make === undefined) throw new Error(`no row ${of}`);
  return make(more);
};

function edit(
  of: string,
  fields: Record<string, unknown>,
  more: Partial<Change> = {},
): Change {
  return changeOf("updated", row(of, fields), {
    changed: new Set(Object.keys(fields)),
    ...more,
  });
}
const tags = { added: ["new"], removed: ["old"] };
const highlight = (id: number) =>
  run.vendor.sources
    .flatMap((source) => source.highlights)
    .find((one) => one.id === id);
const added = () =>
  run.vendor.sources.flatMap(({ source, highlights }) =>
    source === "marfa" ? highlights : [],
  );

describe("an edit in Marfa", () => {
  const readerNote = 'PATCH /v3/update/hi-1/ {"notes":"Mine"}';
  it.each([
    ["kindle", { note: "Mine" }, ['PATCH /v2/highlights/21/ {"note":"Mine"}']],
    ["kindle", { text: "Mine" }, ['PATCH /v2/highlights/21/ {"text":"Mine"}']],
    [
      "kindle",
      { color: "blue" },
      ['PATCH /v2/highlights/21/ {"color":"blue"}'],
    ],
    ["reader", { note: "Mine" }, [readerNote]],
    ["exported", { note: "Mine" }, [readerNote]],
    [
      "reader",
      { color: "blue" },
      ['PATCH /v2/highlights/11/ {"color":"blue"}'],
    ],
    [
      "exported",
      { color: "blue" },
      ['PATCH /v2/highlights/11/ {"color":"blue"}'],
    ],
    ["kindle", { note: undefined }, ['PATCH /v2/highlights/21/ {"note":""}']],
    ["reader", { note: undefined }, ['PATCH /v3/update/hi-1/ {"notes":""}']],
    ["kindle", { note: "Note " }, []],
    ["reader", { note: "Note " }, []],
  ])("to a %s highlight sends %o as %o", async (of, fields, sent) => {
    for (const env of [{}, reader]) {
      await run.vendor.close();
      await start(env);
      const answer = await run.change(edit(of, fields));
      expect(run.sent()).toEqual(sent);
      for (const [field, value] of Object.entries(fields))
        expect(answer?.properties[field]).toEqual(
          value === "Note " ? "Note" : (value ?? ""),
        );
    }
  });

  it.each([
    [
      "kindle",
      ["DELETE /v2/highlights/21/tags/1/", "POST /v2/highlights/21/tags/"],
    ],
    ["reader", ["PATCH /v3/update/hi-1/"]],
    ["exported", ["PATCH /v3/update/hi-1/"]],
  ])(
    "to a %s highlight's tags changes those alone and keeps what the person added at Readwise",
    async (of, sent) => {
      highlight(21)?.tags?.push({ name: "theirs" });
      const held = run.vendor.documents.get("hi-1");
      Object.assign(held?.tags ?? {}, { theirs: { name: "theirs" } });
      const answer = await run.change(edit(of, {}, { tags }));
      expect(
        run.vendor.writes.map(({ method, path }) => `${method} ${path}`),
      ).toEqual(sent);
      expect(answer?.tags).toEqual(["theirs", "new"]);
    },
  );

  it.each(["reader", "exported"])(
    "to a %s highlight's text is kept, sent nowhere, and left alone by the answer to another edit",
    async (of) => {
      await run.change(edit(of, { text: "Mine" }));
      expect(run.sent()).toEqual([]);
      const answer = await run.change(
        edit(of, { text: "Mine", note: "Also mine" }),
      );
      expect(run.sent()).toEqual([
        'PATCH /v3/update/hi-1/ {"notes":"Also mine"}',
      ]);
      // The answer speaks for Readwise, so the kit keeps the row's own text beside it.
      expect(answer?.properties["text"]).toBe("Reader passage");
      expect(highlight(11)?.text).toBe("Reader passage");
    },
  );

  it("records the first value it replaced and the last two, lost answers and repeats included", async () => {
    let replaced: string[] | undefined;
    const set = async (value: string) => {
      const answer = await run.change(
        edit(
          "kindle",
          { text: value, readwise_replaced: replaced },
          { changed: new Set(["text"]) },
        ),
      );
      replaced = answer?.properties["readwise_replaced"] as string[];
    };
    run.vendor.uncertain();
    await expect(set("One")).rejects.toBeInstanceOf(Unreachable);
    await set("One");
    expect(replaced).toEqual([expect.stringMatching(/^text:[0-9a-f]{12}$/)]);
    const [first] = replaced ?? [];
    await set("Two");
    await set("Three");
    const [, second, third] = replaced ?? [];
    await set("Four");
    expect(replaced).toHaveLength(3);
    expect(replaced?.slice(0, 2)).toEqual([first, third]);
    expect(replaced).not.toContain(second);
  });

  it("says Readwise holds the other favorite, since no API sets one", async () => {
    for (const of of ["kindle", "reader"]) {
      const answer = await run.change(edit(of, {}, { favorite: true }));
      expect(answer?.favorite).toBe(false);
    }
    expect(run.sent()).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, Partial<Change>, string]>([
    ["an empty text", { text: "  " }, {}, "without text"],
    ["a text too long", { text: "x".repeat(8_192) }, {}, "8191"],
    ["a note too long", { note: "x".repeat(8_192) }, {}, "8191"],
    [
      "a tag too long",
      { note: "Mine" },
      { tags: { added: ["x".repeat(128)], removed: [] } },
      "127",
    ],
  ])("refuses %s before it sends anything", async (_, fields, more, said) => {
    await expect(run.change(edit("kindle", fields, more))).rejects.toThrow(
      said,
    );
    expect(run.vendor.requests).toEqual([]);
  });

  it.each(["kindle", "reader"])(
    "to a %s highlight Readwise no longer has stays in Marfa",
    async (of) => {
      run.vendor.sources.splice(0);
      run.vendor.documents.clear();
      await expect(
        run.change(edit(of, { note: "Mine" })),
      ).rejects.toBeInstanceOf(Refused);
      expect(run.sent()).toEqual([]);
    },
  );

  it.each([
    ["kindle", /PATCH \/v2\/highlights\//, { note: "Mine", text: "Mine" }],
    ["kindle", /DELETE .*tags/, {}],
    ["kindle", /POST .*tags/, {}],
    ["reader", /PATCH \/v3\/update\//, { note: "Mine" }],
    ["reader", /PATCH \/v2\/highlights\//, { note: "Mine", color: "pink" }],
  ])(
    "to a %s highlight goes through once where %s loses its answer or is throttled",
    async (of, on, fields) => {
      for (const how of ["lost", "throttled"] as const) {
        await run.vendor.close();
        await start();
        run.vendor.fail(how, on);
        const change = edit(of, fields, { tags });
        await expect(run.change(change)).rejects.toBeInstanceOf(Unreachable);
        if (how === "throttled") pastTheLimit();
        const answer = await run.change(change);
        expect(answer?.properties).toMatchObject(fields);
        expect(answer?.tags).toContain("new");
        expect(answer?.tags).not.toContain("old");
        vi.useRealTimers();
      }
    },
  );

  it("goes on at Readwise while the token has no access to Reader", async () => {
    run.vendor.deny(/ \/v3\//);
    await run.change(edit("kindle", { note: "Mine" }));
    expect(highlight(21)?.note).toBe("Mine");
    await expect(
      run.change(edit("reader", { note: "Mine" })),
    ).rejects.toMatchObject({ name: "Unreachable", scope: "Reader" });
  });

  it.each<[string, Partial<Change>, RegExp]>([
    ["kindle", {}, /GET .v2.highlights.21.$/],
    ["kindle", { tags }, /GET .v2.highlights.21.tags/],
    ["reader", {}, /GET .v3.list/],
  ])(
    "to a %s highlight with %o waits where the read before it fails at %s",
    async (of, more, on) => {
      const change = edit(of, { note: "Mine" }, more);
      for (const how of ["down", "lost", "garbled", "missing"] as const) {
        if (how === "missing" && more.tags === undefined) continue;
        run.vendor.fail(how, on);
        await expect(run.change(change)).rejects.toBeInstanceOf(Unreachable);
      }
      await run.change(change);
    },
  );

  it("says so where Readwise loses the highlight between the read and the write", async () => {
    run.vendor.fail("missing", /PATCH/);
    const sent = run.change(edit("kindle", { note: "Mine" }));
    await expect(sent).rejects.toBeInstanceOf(Refused);
    await expect(sent).rejects.toThrow("no longer has this");
  });

  it("goes nowhere from a row whose highlight Reader's link gives another", async () => {
    run.links.set("primary:reader-highlight:hi-1", "original");
    await expect(
      run.change(edit("exported", { note: "Mine" })),
    ).rejects.toThrow(
      "Another item in Marfa holds this highlight, so a change to this one stays in Marfa",
    );
    expect(run.sent()).toEqual([]);
  });

  it("to a color waits until Readwise has the highlight", async () => {
    await expect(
      run.change(edit("reader", { color: "blue", readwise_id: undefined })),
    ).rejects.toBeInstanceOf(Unreachable);
    expect(run.sent()).toEqual([]);
  });
});

function made(
  source: Item,
  fields: Record<string, unknown> = {},
  more: Partial<Change> = {},
  id = "made",
): Change {
  return changeOf(
    "created",
    rowOf(
      "highlight",
      { text: "a new passage", note: "My note", ...fields },
      { id },
    ),
    {
      connections: {
        "excerpt-of": {
          added: [{ ...source, position: null }],
          removed: [],
          moved: [],
        },
      },
      tags: { added: ["mine"], removed: [] },
      ...more,
    },
  );
}

describe("a highlight made in Marfa", () => {
  it.each([book, article])(
    "is no favorite, whatever Marfa holds",
    async (source) => {
      for (const favorite of [false, true]) {
        const answer = await run.change(
          made(
            source,
            { text: "a new" },
            { favorite },
            `is-${String(favorite)}`,
          ),
        );
        expect(answer?.favorite).toBe(false);
        run.links.clear();
      }
    },
  );

  it("goes to a source of Marfa's own, the note after it so it never replaces another's", async () => {
    const answer = await run.change(
      made(book, { color: "blue", location: 12, location_type: "page" }),
    );
    const own = run.vendor.sources.find(({ source }) => source === "marfa");
    const id = own?.highlights[0]?.id ?? 0;
    expect(own).toMatchObject({
      title: "A Book",
      author: "Author",
      category: "books",
      highlights: [
        {
          text: "a new passage",
          note: "My note",
          color: "blue",
          location: 12,
          location_type: "page",
          highlighted_at: "2026-10-15T00:00:00Z",
        },
      ],
    });
    expect(run.vendor.writes[0]?.body["highlights"]).toEqual([
      expect.not.objectContaining({ note: expect.anything() as unknown }),
    ]);
    expect(run.links.get(`primary:highlight:${String(id)}`)).toBe("made");
    expect(answer?.properties).toMatchObject({
      canonical_key: `primary:highlight:${String(id)}`,
      readwise_id: String(id),
      readwise_source_id: String(own?.user_book_id),
      readwise_source: "marfa",
      note: "My note",
      color: "blue",
    });
    // Left out, so it stays under the source it was made in.
    expect(answer?.connections).toBeUndefined();
    expect(answer?.tags).toContain("mine");
  });

  it.each([{}, reader])(
    "in a document goes to Reader (%o)",
    async (env: Record<string, unknown>) => {
      await run.vendor.close();
      await start(env);
      const answer = await run.change(made(article, { color: "pink" }));
      expect(run.sent()).toEqual([
        'POST /v3/save/ {"parent_id":"doc-1","content":"a new passage"}',
        expect.stringMatching(
          /^PATCH \/v3\/update\/made-\d+\/ \{"notes":"My note","tags":\["mine"\]\}$/,
        ),
        expect.stringMatching(/^PATCH \/v2\/highlights\/\d+\/ .*pink/),
      ]);
      expect(answer?.properties).toMatchObject({
        reader_managed: true,
        readwise_source: "reader",
        text: "a new passage",
        note: "My note",
        color: "pink",
      });
      expect(answer?.connections).toBeUndefined();
    },
  );

  it.each([
    ["Reader cannot find", { text: "words that are not there" }, 1],
    ["Reader may not be written", { text: "a new passage" }, 0],
  ])(
    "goes to a source of Marfa's own where %s the passage, or waits",
    async (_, fields, finds) => {
      if (finds === 0) run.vendor.deny(/ \/v3\//);
      const change = made(article, fields);
      if (finds === 0) {
        await expect(run.change(change)).rejects.toMatchObject({
          scope: "Reader",
        });
        expect(added()).toEqual([]);
        return;
      }
      const answer = await run.change(change);
      expect(answer?.properties["readwise_source"]).toBe("marfa");
      expect(added()).toHaveLength(1);
      expect(run.vendor.sources[0]?.external_id).toBe("doc-1");
    },
  );

  it.each([
    "/v2/highlights/$",
    "/v2/highlights/\\d+/$",
    "/v2/highlights/\\d+/tags",
  ])(
    "is made once where %s loses its answer, is throttled or finds Readwise down",
    async (where) => {
      for (const how of ["lost", "throttled", "down"] as const) {
        await run.vendor.close();
        await start();
        run.vendor.fail(how, new RegExp(`^(POST|PATCH) ${where}`));
        const change = made(book);
        await expect(run.change(change)).rejects.toBeInstanceOf(Unreachable);
        if (how === "throttled") pastTheLimit();
        await run.change(change);
        expect(added()).toMatchObject([
          { note: "My note", tags: [{ name: "mine" }] },
        ]);
        vi.useRealTimers();
      }
    },
  );

  it.each(["/v3/save/", "/v3/update/", "/v2/highlights/"])(
    "in a document is made once where %s loses its answer or is throttled",
    async (where) => {
      for (const how of ["lost", "throttled"] as const) {
        await run.vendor.close();
        await start();
        run.vendor.fail(how, new RegExp(`^(POST|PATCH) ${where}`));
        const change = made(article, { color: "pink" });
        await expect(run.change(change)).rejects.toBeInstanceOf(Unreachable);
        if (how === "throttled") pastTheLimit();
        await run.change(change);
        const passages = [...run.vendor.documents.values()].filter(
          ({ content }) => content === "a new passage",
        );
        expect(passages).toMatchObject([{ notes: "My note" }]);
        expect(added()).toEqual([]);
        vi.useRealTimers();
      }
    },
  );

  it.each(["journal", "link", "acknowledge"] as const)(
    "is made once where the run stops at the %s",
    async (at) => {
      for (const source of [book, article]) {
        const id = `made-${source.properties["readwise_id"] as string}`;
        run.stopAt(at);
        const change = made(source, {}, {}, id);
        await expect(run.change(change)).rejects.toThrow("stopped");
        await run.change(change);
      }
      expect(added()).toHaveLength(1);
      expect(run.vendor.documents.size).toBe(3);
    },
  );

  it("takes a highlight of the same text only where no row holds it and no other note would be lost", async () => {
    const first = await run.change(made(book, { note: undefined }));
    const id = first?.properties["readwise_id"];
    await expect(
      run.change(made(book, {}, {}, "second")),
    ).rejects.toBeInstanceOf(Refused);
    expect(added()).toMatchObject([{ note: "" }]);

    run.links.clear();
    Object.assign(added()[0] ?? {}, { note: "Theirs" });
    await expect(run.change(made(book, {}, {}, "third"))).rejects.toThrow(
      "already has",
    );
    expect(added()).toMatchObject([{ note: "Theirs" }]);

    const taken = await run.change(
      made(book, { note: undefined }, {}, "fourth"),
    );
    expect(taken?.properties).toMatchObject({
      readwise_id: id,
      note: "Theirs",
    });
  });

  it("in a document that already has it is refused where another row holds it", async () => {
    run.links.set("primary:reader-highlight:hi-1", "other");
    await expect(
      run.change(made(article, { text: "Reader passage", note: undefined })),
    ).rejects.toThrow("already has");
    expect(run.vendor.documents.get("hi-1")?.notes).toBe("Note");

    run.links.clear();
    run.links.set("primary:highlight:11", "other");
    const second = { text: "Reader passage", note: undefined };
    await expect(
      run.change(made(article, second, {}, "second")),
    ).rejects.toThrow("already has");
  });

  it.each<[string, Change, string]>([
    ["without text", made(book, { text: " " }), "without text"],
    ["with a text too long", made(book, { text: "x".repeat(8_192) }), "8191"],
    ["with a note too long", made(book, { note: "x".repeat(8_192) }), "8191"],
    [
      "with a tag too long",
      made(book, {}, { tags: { added: ["x".repeat(128)], removed: [] } }),
      "127",
    ],
    ["without a source", made(book, {}, { connections: {} }), "source"],
  ])("%s is refused before anything is sent", async (_, change, said) => {
    await expect(run.change(change)).rejects.toThrow(said);
    expect(run.vendor.requests).toEqual([]);
    expect(run.intents.size).toBe(0);
  });

  it("gets its color once Readwise has it from Reader, and goes on without after a day", async () => {
    run.vendor.readerReaches(false);
    const change = made(article, { color: "pink" });
    await expect(run.change(change)).rejects.toBeInstanceOf(Unreachable);
    run.vendor.readerReaches(true);
    expect((await run.change(change))?.properties["color"]).toBe("pink");

    run.vendor.readerReaches(false);
    const late = made(article, { text: "then", color: "pink" }, {}, "late");
    await expect(run.change(late)).rejects.toBeInstanceOf(Unreachable);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1_000);
    await run.change(late);
    expect(run.conditions.has("readwise:color:late")).toBe(true);
  });
});

const bin = (item: Item, kind: "trashed" | "purged" = "trashed"): Change =>
  changeOf(kind, { ...item, state: "trashed" });

describe("the bin", () => {
  it.each([
    ["kindle", "DELETE /v2/highlights/21/"],
    ["reader", "DELETE /v3/delete/hi-1/"],
    ["exported", "DELETE /v3/delete/hi-1/"],
  ])(
    "deletes a %s highlight, once over a lost answer and a later purge",
    async (of, sent) => {
      run.vendor.uncertain();
      await expect(run.change(bin(row(of)))).rejects.toBeInstanceOf(
        Unreachable,
      );
      await run.change(bin(row(of)));
      expect(run.sent()).toEqual([sent, sent]);
      await run.change(bin(row(of), "purged"));
      expect(run.sent()).toHaveLength(2);
    },
  );

  it("deletes once where a highlight went from the bin for good between two runs", async () => {
    await run.change(bin(row("kindle"), "purged"));
    expect(run.sent()).toEqual(["DELETE /v2/highlights/21/"]);
  });

  it("waits where Readwise limits the deletes", async () => {
    run.vendor.fail("throttled", /DELETE/);
    await expect(run.change(bin(row("kindle")))).rejects.toMatchObject({
      name: "Unreachable",
      scope: "Readwise",
    });
    pastTheLimit();
    await run.change(bin(row("kindle")));
    expect(highlight(21)?.is_deleted).toBe(true);
  });

  it("deletes a highlight only Readwise says came from Reader there", async () => {
    const item = row("exported", { readwise_source: undefined });
    await run.change(bin(item, "purged"));
    expect(run.sent()).toEqual(["DELETE /v3/delete/hi-1/"]);
  });

  it("waits where Readwise does not say where a highlight is from", async () => {
    const item = bin(row("exported", { readwise_source: undefined }), "purged");
    run.vendor.fail("down", /GET .v2.export/);
    await expect(run.change(item)).rejects.toBeInstanceOf(Unreachable);
    expect(run.sent()).toEqual([]);
    await run.change(item);
    expect(run.sent()).toEqual(["DELETE /v3/delete/hi-1/"]);
  });

  it.each([
    ["without a link", { canonical_key: undefined }],
    ["linked by its Highlights ID", {}],
  ])(
    "leaves a highlight that Reader's link gives another row, %s",
    async (_, more) => {
      const item = row("exported", more);
      run.links.set("primary:reader-highlight:hi-1", "original");
      await run.change(bin(item));
      await run.change(bin(item, "purged"));
      expect(run.sent()).toEqual([]);

      // Nothing but that other row held it back.
      run.links.clear();
      await run.change(bin(row("exported")));
      expect(run.sent()).toEqual(["DELETE /v3/delete/hi-1/"]);
    },
  );

  // As v0.0.61 could link a copy: to the highlight that its original holds.
  describe("of two rows that go by one highlight", () => {
    const copied = (item: Item): Item => {
      const copy = { ...item, id: "copy" };
      delete copy.source_id;
      return copy;
    };
    const placement = { "excerpt-of": [article] };

    it.each([
      [
        "by its Highlights ID, Reader off",
        "exported",
        copied(row("reader", { readwise_id: undefined })),
      ],
      [
        "by its Highlights ID, and the copy says so",
        "exported",
        copied(row("reader")),
      ],
      ["by Reader's link", "reader", copied(row("exported"))],
      ["by the same link", "kindle", copied(row("kindle"))],
    ])("goes by the one brought in, %s", async (_, of, second) => {
      const first = row(of);
      // One link may be both rows', and the lookup in these tests gives the last.
      for (const item of [second, first])
        run.links.set(String(item.properties["canonical_key"]), item.id);
      run.made.add(second.id);
      await expect(
        run.change(
          changeOf(
            "updated",
            { ...second, properties: { ...second.properties, note: "Mine" } },
            {
              changed: new Set(["note"]),
              placement,
            },
          ),
        ),
      ).rejects.toThrow("Another item in Marfa holds this highlight");
      for (const kind of ["trashed", "purged"] as const) {
        run.conditions.clear();
        await run.change({ ...bin(second, kind), placement });
        expect([...run.conditions]).toEqual([
          [
            "readwise:highlight-kept:copy",
            "Another item in Marfa holds this highlight, so it stays in Readwise",
          ],
        ]);
      }
      expect(run.sent()).toEqual([]);

      await run.change(edit(of, { note: "Mine" }));
      await run.change(bin(first));
      expect(run.sent().map((one) => one.split(" ")[0])).toEqual([
        "PATCH",
        "DELETE",
      ]);
    });

    it("keeps the highlight where a purge says too little to look for the other", async () => {
      const item = copied(row("reader", { readwise_id: undefined }));
      await run.change(bin(item, "purged"));
      expect(run.sent()).toEqual([]);
      expect([...run.conditions.values()]).toEqual([
        "Nothing shows whether another item in Marfa holds this highlight, so it stays in Readwise",
      ]);
      // Its trash says what the highlight is in.
      await run.change({ ...bin(item), placement });
      expect(run.sent()).toEqual(["DELETE /v3/delete/hi-1/"]);
    });

    it("keeps the original's from a create that was linked to it and not finished", async () => {
      run.links.set("primary:highlight:11", "original");
      const { item, ...change } = made(article);
      await run.context.outbound.save(
        { ...change, item },
        {
          request: {
            op: "fill",
            api: "Reader",
            id: "hi-1",
            since: item.created_at,
          },
          baseline: null,
        },
      );
      await run.change(bin(item, "purged"));
      expect(run.sent()).toEqual([]);
      expect(run.conditions.has("readwise:highlight-kept:made")).toBe(true);
      expect(run.intents.size).toBe(0);
    });

    it("goes by neither where both were made in Marfa", async () => {
      const [first, second] = [copied(row("reader")), copied(row("reader"))];
      first.id = "first";
      run.links.set("primary:reader-highlight:hi-1", "first");
      run.made.add("first");
      await run.change(bin(second));
      expect(run.sent()).toEqual([]);
      run.links.clear();
      await run.change(bin(first));
      expect(run.sent()).toEqual(["DELETE /v3/delete/hi-1/"]);
    });
  });

  it("deletes nothing for a row without a link, whatever IDs it holds", async () => {
    for (const of of ["kindle", "reader", "exported"])
      for (const kind of ["trashed", "purged"] as const)
        await run.change(bin(row(of, { canonical_key: undefined }), kind));
    expect(run.vendor.requests).toEqual([]);
  });

  it("deletes nothing for an archived highlight", async () => {
    await run.change(changeOf("archived", row("kindle")));
    await run.change(changeOf("restored", row("kindle"), { was: "archived" }));
    expect(run.vendor.requests).toEqual([]);
  });

  it.each([
    ["trashed", book],
    ["purged", book],
    ["trashed", article],
    ["purged", article],
  ] as const)(
    "%s over a create that is linked deletes what it made",
    async (kind, source) => {
      run.vendor.fail("lost", /^PATCH/);
      const change = made(source);
      await expect(run.change(change)).rejects.toBeInstanceOf(Unreachable);
      await run.change(bin(change.item, kind));
      expect(added().every((one) => one.is_deleted)).toBe(true);
      expect(run.vendor.documents.size).toBe(2);
      expect(run.intents.size).toBe(0);
    },
  );

  describe("over a create with no answer", () => {
    const lose = async (source: Item, how: Fault = "lost") => {
      run.vendor.fail(how, /^POST/);
      const change = made(source);
      await expect(run.change(change)).rejects.toBeInstanceOf(Unreachable);
      return change.item;
    };
    const left = () => [
      ...added().filter((one) => one.is_deleted !== true),
      ...[...run.vendor.documents.values()].filter(
        ({ content }) => content === "a new passage",
      ),
    ];

    it.each([
      ["trashed", book],
      ["purged", book],
      ["trashed", article],
      ["purged", article],
    ] as const)("%s deletes what it made", async (kind, source) => {
      const item = await lose(source);
      expect(left()).toHaveLength(1);
      await run.change(bin(item, kind));
      expect(left()).toEqual([]);
      expect(run.intents.size).toBe(0);
    });

    it.each([book, article])(
      "that made nothing deletes nothing",
      async (at) => {
        const item = await lose(at, "down");
        await run.change(bin(item));
        expect(run.sent().filter((one) => one.startsWith("DELETE"))).toEqual(
          [],
        );
        expect(run.intents.size).toBe(0);
      },
    );

    it.each([book, article])(
      "leaves what another row has taken since",
      async (source) => {
        const item = await lose(source);
        await run.change(made(source, {}, {}, "second"));
        await run.change(bin(item));
        expect(left()).toHaveLength(1);
        expect(run.intents.size).toBe(0);
      },
    );

    it("leaves the person's own newer highlight of the passage in Reader where a refused token made nothing", async () => {
      const item = await lose(article, "unauthorized");
      run.vendor.documents.set("theirs", {
        id: "theirs",
        category: "highlight",
        parent_id: "doc-1",
        content: "a new passage",
        created_at: new Date().toISOString(),
      });
      await run.change(bin(item));
      expect(left()).toHaveLength(1);
      expect(run.intents.size).toBe(0);
    });

    it.each([
      [
        "leaves the person's own newer highlight of the passage where Reader refused it",
        false,
      ],
      [
        "deletes what a try before made, whatever Reader said to a later one",
        true,
      ],
    ])("%s", async (_, isMade) => {
      const change = made(article, {}, { connections: {} });
      Object.assign(change.item.properties, {
        reader_parent_id: "doc-1",
        readwise_source: "reader",
      });
      if (isMade) {
        run.vendor.fail("lost", /^POST/);
        await expect(run.change(change)).rejects.toBeInstanceOf(Unreachable);
      }
      run.vendor.fail("missing", /^POST/);
      await expect(run.change(change)).rejects.toBeInstanceOf(Refused);
      if (!isMade)
        run.vendor.documents.set("theirs", {
          id: "theirs",
          category: "highlight",
          parent_id: "doc-1",
          content: "a new passage",
          created_at: new Date().toISOString(),
        });
      await run.change(bin(change.item));
      expect(left()).toHaveLength(isMade ? 0 : 1);
      expect(run.intents.size).toBe(0);
    });

    it("leaves the person's own older highlight of the passage in Reader", async () => {
      run.vendor.documents.set("theirs", {
        id: "theirs",
        category: "highlight",
        parent_id: "doc-1",
        content: "a new passage",
        created_at: "2026-01-01T00:00:00Z",
      });
      await run.change(bin(await lose(article)));
      expect(left()).toHaveLength(1);
      expect(run.intents.size).toBe(0);
    });

    it.each([
      ["a minute before", -60_000],
      ["ten minutes after", 600_000],
    ])(
      "waits where the highlight in Reader, made %s, may be the person's",
      async (_, offset) => {
        const item = await lose(article);
        const [held] = left();
        Object.assign(held ?? {}, {
          created_at: new Date(Date.now() + offset).toISOString(),
        });
        await expect(run.change(bin(item))).rejects.toThrow("may be yours");
        expect(left()).toHaveLength(1);
        expect(run.intents.size).toBe(1);

        run.vendor.documents.delete(String(held?.id));
        await run.change(bin(item));
        expect(run.intents.size).toBe(0);
      },
    );

    it.each([
      [book, /GET .v2.export/],
      [article, /GET .v3.list/],
    ])("waits where what it made cannot be read", async (source, on) => {
      const item = await lose(source);
      run.vendor.fail("down", on);
      await expect(run.change(bin(item))).rejects.toBeInstanceOf(Unreachable);
      expect(run.intents.size).toBe(1);
      await run.change(bin(item));
      expect(left()).toEqual([]);
    });
  });

  it("offers its deletes to be held, each once and against the whole library", async () => {
    const trashes = Array.from({ length: 21 }, (_, at) =>
      bin(
        rowOf(
          "highlight",
          {
            canonical_key: `primary:highlight:${String(100 + at)}`,
            readwise_id: String(100 + at),
            readwise_source: "kindle",
          },
          { id: `row-${String(at)}` },
        ),
      ),
    );
    await run.preflight({
      trashes: [...trashes, ...trashes.slice(0, 1)],
      purges: [bin(row("reader"), "purged")],
    });
    expect(run.held).toHaveLength(1);
    const [batch] = run.held;
    expect(batch).toMatchObject({ vendor: "Readwise", things: "highlights" });
    expect(batch?.from).toHaveLength(1);
    expect(batch?.from[0]).toMatchObject({ where: "in the library", size: 2 });
    expect(batch?.from[0]?.deletes).toHaveLength(22);
    expect(batch?.from[0]?.deletes[0]).toEqual({
      id: "highlight:hi-1",
      trashed: false,
    });
    expect(run.sent()).toEqual([]);

    await run.change(bin(row("kindle")));
    await run.preflight({ purges: [bin(row("kindle"), "purged")] });
    expect(run.held).toHaveLength(1);
  });
});

describe("a restore from the bin", () => {
  const back = (item: Item, source: Item): Change =>
    changeOf("restored", item, {
      was: "trashed",
      connections: {
        "excerpt-of": {
          added: [{ ...source, position: null }],
          removed: [],
          moved: [],
        },
      },
      tags: { added: ["mine"], removed: [] },
    });

  it("makes a highlight again in a source of Marfa's own, with all it held", async () => {
    await run.change(bin(row("kindle")));
    const item = row("kindle", { color: "blue", external_id: "theirs" });
    expect(await run.remake(back(item, book))).toBe(true);
    expect(added()).toMatchObject([
      { text: "Kindle passage", note: "Note", color: "blue" },
    ]);
    expect(run.links.get(`primary:highlight:${String(added()[0]?.id)}`)).toBe(
      item.id,
    );
    // Before the next read, the row still holds the old IDs beside its new link.
    await run.change(
      bin({
        ...item,
        properties: {
          ...item.properties,
          canonical_key: `primary:highlight:${String(added()[0]?.id)}`,
        },
      }),
    );
    expect(added()[0]?.is_deleted).toBe(true);
  });

  it.each([
    ["the passage Reader gave", { reader_passage: "Reader passage" }],
    ["the text without its Markdown", { readwise_text: "**Reader** passage" }],
  ])("marks a document again from %s", async (_, more) => {
    await run.change(bin(row("reader")));
    const item = row("reader", {
      text: "My own words",
      color: "pink",
      ...more,
    });
    expect(await run.remake(back(item, article))).toBe(true);
    const again = [...run.vendor.documents.values()].find(
      ({ category }) => category === "highlight",
    );
    expect(again).toMatchObject({ content: "Reader passage", notes: "Note" });
    expect(added()).toEqual([]);
    expect(
      run.vendor.sources[0]?.highlights.find((one) => !one.is_deleted)?.color,
    ).toBe("pink");
  });

  it.each(["reader", "exported"])(
    "marks a document again from the passage a %s highlight had when it went",
    async (of) => {
      const item = row(of, { text: "My own words" });
      await run.change(bin(item));
      expect(await run.remake(back(item, article))).toBe(true);
      expect([...run.vendor.documents.values()]).toContainEqual(
        expect.objectContaining({ content: "Reader passage" }),
      );
    },
  );

  it("makes nothing while the highlight still stands", async () => {
    for (const of of ["kindle", "reader", "exported"])
      expect(await run.remake(back(row(of), book))).toBe(false);
    expect(run.sent()).toEqual([]);
  });

  it.each([
    ["kindle", book],
    ["reader", article],
  ])("leaves a %s highlight made again as no favorite", async (of, source) => {
    await run.change(bin(row(of)));
    const answers: unknown[] = [];
    const { outbound } = run.context;
    const acknowledge = outbound.acknowledge.bind(outbound);
    outbound.acknowledge = (id, token, answer) => {
      answers.push(answer);
      return acknowledge(id, token, answer);
    };
    await run.remake({ ...back(row(of), source), favorite: false });
    expect(answers).toMatchObject([{ favorite: false }]);
  });

  it("is made once where its answer is lost", async () => {
    await run.change(bin(row("kindle")));
    run.vendor.uncertain();
    const change = back(row("kindle"), book);
    await expect(run.remake(change)).rejects.toBeInstanceOf(Unreachable);
    expect(await run.remake(change)).toBe(true);
    expect(added()).toHaveLength(1);
  });
});
