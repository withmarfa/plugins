import { afterEach, describe, expect, it, vi } from "vitest";
import { sendings } from "./returned-library.js";
import { fixture, readerOn } from "./support.js";

const inReader = "2020-10-01T10:00:00.000Z";
// A real account's export is later than Reader for most highlights, by 0.3 seconds at most (read 2026-12-25).
const inExport = "2020-10-01T10:00:00.300Z";

afterEach(() => {
  vi.useRealTimers();
});

async function library(incremental = false) {
  const run = await fixture({}, incremental);
  const [source] = run.vendor.sources;
  const [highlight] = source?.highlights ?? [];
  const document = run.vendor.documents.get("hi-1");
  const article = run.vendor.documents.get("doc-1");
  if (!source || !highlight || !document || !article)
    throw new Error("the fixture changed");
  source.updated_at = highlight.updated_at = inExport;
  article.updated_at = inReader;
  Object.assign(document, {
    notes: "From Reader",
    tags: { mine: { name: "mine" } },
    highlight_offset: 40,
    updated_at: inReader,
  });
  const row = () => {
    const [held, ...others] = run
      .rows("readwise.highlight")
      .filter((one) => one.source_id === "primary:highlight:11");
    if (held === undefined || others.length > 0)
      throw new Error("not one row of the highlight");
    return held;
  };
  const tags = () => [...(run.marfa.tags.get(row().id) ?? [])];
  const problems = () => run.marfa.problems.get("readwise") ?? {};
  return { ...run, highlight, document, row, tags, problems };
}

const followed = {
  canonical_key: "primary:reader-highlight:hi-1",
  reader_id: "hi-1",
  reader_parent_id: "doc-1",
  readwise_id: "11",
  note: "From Reader",
  start_location: "40",
};

describe("a highlight that the export gives a later time than Reader does", () => {
  it("follows Reader from the first run that lists it", async () => {
    const run = await library();
    await run.once(readerOn);
    expect(run.row().properties).toMatchObject(followed);
    expect(run.tags()).toEqual(["mine"]);
    await run.once(readerOn);
    expect(run.row().properties).toMatchObject(followed);
    expect(run.problems()).toEqual({});
  });

  it("follows Reader once Reader is turned on, in the same row and under Reader's document", async () => {
    const run = await library();
    await run.once();
    const { id, properties } = run.row();
    expect(properties).toMatchObject({
      canonical_key: "primary:highlight:11",
      note: "Note",
    });
    await run.once(readerOn);
    expect(run.row()).toMatchObject({ id, properties: followed });
    expect(run.tags()).toEqual(["mine"]);
    const document = run
      .rows("readwise.source")
      .find(
        ({ properties: { canonical_key: link } }) =>
          link === "primary:reader-document:doc-1",
      );
    expect(
      run.marfa.edges
        .filter(({ from_id }) => from_id === id)
        .map(({ to_id }) => to_id),
    ).toEqual([document?.id]);
    // Reader's title of the document differs from the export's.
    expect(Object.keys(run.problems())).toEqual([
      "readwise:reader-adoption:doc-1",
    ]);
  });

  it("follows Reader from its next daily read where Reader has listed it before", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const run = await library(true);
    run.vendor.documents.delete("hi-1");
    await run.once(readerOn);
    run.vendor.documents.set("hi-1", run.document);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    await run.once(readerOn);
    expect(run.row().properties["canonical_key"]).toBe("primary:highlight:11");
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    await run.once(readerOn);
    expect(run.row().properties).toMatchObject(followed);
    expect(run.problems()).toEqual({});
  });

  it("goes by Reader's times after that, with Reader on or off", async () => {
    const run = await library();
    await run.once();
    await run.once(readerOn);
    // Later than Reader's last time, and earlier than the export's.
    Object.assign(run.document, {
      notes: "Changed",
      updated_at: "2020-10-01T10:00:00.100Z",
    });
    await run.once(readerOn);
    expect(run.row().properties["note"]).toBe("Changed");
    Object.assign(run.document, {
      notes: "Changed again",
      updated_at: "2020-10-01T10:00:00.200Z",
    });
    await run.once();
    expect(run.row().properties["note"]).toBe("Changed again");
    Object.assign(run.document, { notes: "Late", updated_at: inReader });
    await run.once();
    expect(run.row().properties["note"]).toBe("Changed again");
  });

  it.each([
    [
      "is later than Reader's change",
      inReader,
      "Mine",
      ["PATCH /v3/update/hi-1/"],
    ],
    [
      "is earlier than Reader's change",
      "2099-01-01T00:00:00.000Z",
      "From Reader",
      [],
    ],
  ])(
    "settles an edit of the note that waits as before, where it %s",
    async (_, updated_at, note, sent) => {
      const run = await library();
      run.document.updated_at = updated_at;
      run.highlight.updated_at = updated_at.replace(".000Z", ".300Z");
      await run.once();
      run.marfa.edit(run.row().id, { note: "Mine" });
      await run.once(readerOn);
      expect(run.row().properties).toMatchObject({ ...followed, note });
      expect(sendings(run.vendor)).toEqual(sent);
      expect(run.document.notes).toBe(note);
    },
  );
});
