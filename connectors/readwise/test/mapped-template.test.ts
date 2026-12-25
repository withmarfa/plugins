import { describe, expect, it, vi } from "vitest";
import { fixture, readerOn } from "./support.js";

vi.mock("@withmarfa/connector/pictures", () => ({
  fetchPicture: () =>
    Promise.resolve({
      ok: true,
      bytes: new Uint8Array([1, 2, 3]),
      mime_type: "image/png",
    }),
}));

const string = { type: "string" };
const document = "primary:reader-document:doc-1";
const highlight = "primary:reader-highlight:hi-1";
const old = "2026-10-01T00:00:00.000Z";

/** Sources and highlights on types with a field made of what Reader says and what the export alone does. */
async function library() {
  const run = await fixture(readerOn, true);
  const { marfa, vendor } = run;
  const [source] = vendor.sources;
  const [marked] = source?.highlights ?? [];
  const article = vendor.documents.get("doc-1");
  const passage = vendor.documents.get("hi-1");
  if (!source || !marked || !article || !passage) throw new Error("no library");
  for (const one of [source, marked, article, passage]) one.updated_at = old;
  Object.assign(source, { readable_title: "Readable" });
  Object.assign(marked, { readwise_url: "https://readwise.io/open/11" });
  marfa.types.set("my.article", {
    id: "my.article",
    fields: { title: string, summary: string },
  });
  marfa.types.set("my.quote", {
    id: "my.quote",
    fields: {
      text: string,
      note: string,
      exact: string,
      color: string,
      summary: string,
    },
  });
  marfa.mapping.version = 1;
  marfa.mapping.kinds["source"] = {
    enabled: true,
    target_type: "my.article",
    tier: "feed",
    fields: {
      title: { from: "title" },
      summary: { template: "{{ title }}: {{ readable_title }}{{ asin }}" },
    },
  };
  marfa.mapping.kinds["highlight"] = {
    enabled: true,
    target_type: "my.quote",
    tier: "feed",
    fields: {
      text: { from: "text" },
      note: { from: "note" },
      exact: { from: "readwise_text" },
      color: { from: "readwise_color" },
      summary: { template: "{{ note }}: {{ readwise_url }}{{ is_discard }}" },
    },
  };
  marfa.saveMapping();
  await run.once();
  const value = (link: string, field: string) =>
    marfa.rows.find(({ properties }) => properties["canonical_key"] === link)
      ?.properties[field];
  const summaries = () =>
    [document, highlight].map((link) => value(link, "summary"));
  expect(summaries()).toEqual([
    "Reader title: Readable",
    "Note: https://readwise.io/open/11",
  ]);
  return {
    ...run,
    source,
    marked,
    summaries,
    /** Reader renames the document and gives the highlight another note, of which the export says nothing. */
    change: () => {
      const updated_at = new Date().toISOString();
      Object.assign(article, { title: "Renamed", updated_at });
      Object.assign(passage, { notes: "Later", updated_at });
    },
    title: () => value(document, "title"),
    note: () => value(highlight, "note"),
  };
}

describe("a field made from a template that reads what only the export says", () => {
  it("keeps it in every later run, and follows Reader", async () => {
    const run = await library();
    const before = run.summaries();
    await run.once();
    await run.once();
    expect(run.summaries()).toEqual(before);
    run.change();
    await run.once();
    expect(run.summaries()).toEqual([
      "Renamed: Readable",
      "Later: https://readwise.io/open/11",
    ]);
  });

  it("takes what changed in the export alone", async () => {
    const run = await library();
    const { highlight } = run.marfa.mapping.kinds;
    if (highlight?.fields === undefined) throw new Error("no mapping");
    highlight.fields["summary"] = { template: "Marked {{ highlighted_at }}" };
    run.marfa.mapping.version += 1;
    run.marfa.saveMapping();
    const mark = (highlighted_at: string) => {
      const updated_at = new Date().toISOString();
      Object.assign(run.marked, { highlighted_at, updated_at });
      Object.assign(run.source, { updated_at });
    };
    for (const at of ["2026-09-01T00:00:00Z", "2026-09-02T00:00:00Z"]) {
      mark(at);
      await run.once();
      expect(run.summaries()[1]).toBe(`Marked ${at}`);
    }
  });

  it("keeps it with Reader off, and follows Reader with the next full read of the export", async () => {
    const run = await library();
    const before = run.summaries();
    const off = { readwise_reader: false };
    await run.once(off);
    await run.once(off);
    expect(run.summaries()).toEqual(before);
    run.change();
    await run.once(off);
    expect([run.title(), run.note()]).toEqual(["Renamed", "Later"]);
    expect(run.summaries()).toEqual(before);
    const state = run.marfa.connectorState?.["state"] as {
      export: Record<string, unknown>;
    };
    delete state.export["fullAt"];
    await run.once(off);
    expect(run.summaries()).toEqual([
      "Renamed: Readable",
      "Later: https://readwise.io/open/11",
    ]);
  });
});

it("keeps a picture's field made from a template when its lost connection is made again", async () => {
  const run = await fixture(readerOn);
  const { marfa, vendor } = run;
  const article = vendor.documents.get("doc-1");
  if (article === undefined) throw new Error("no document");
  article.html_content = '<img src="https://cdn.example.com/a.png">';
  marfa.types.set("my.image", {
    id: "my.image",
    fields: { caption: string, blob_ref: string, mime_type: string },
  });
  marfa.mapping.version = 1;
  marfa.mapping.kinds["picture"] = {
    enabled: true,
    target_type: "my.image",
    tier: "feed",
    fields: {
      caption: { template: "{{ title }} of {{ document_key }}" },
      blob_ref: { from: "blob_ref" },
      mime_type: { from: "mime_type" },
    },
  };
  marfa.saveMapping();
  const picture = () => {
    const [row] = run.rows("my.image");
    if (row === undefined) throw new Error("no picture");
    return {
      caption: row.properties["caption"],
      attached: marfa.edges.filter(({ from_id }) => from_id === row.id).length,
    };
  };
  await run.once();
  await run.once();
  const saved = {
    caption: `Reader picture of ${document}`,
    attached: 1,
  };
  expect(picture()).toEqual(saved);
  marfa.edges = marfa.edges.filter(
    ({ from_id }) => from_id !== run.rows("my.image")[0]?.id,
  );
  await run.once();
  expect(picture()).toEqual(saved);
});
