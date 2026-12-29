import { expect, it } from "vitest";
import { packIdentities } from "../../src/reader/checkpoint.js";
import { fixture, readerOn } from "../support.js";

const old = "2026-10-01T00:00:00.000Z";
const now = () => new Date().toISOString();

const highlight = (id: number, made: string, is_deleted = false) => ({
  id,
  external_id: "hi-1",
  text: "Reader passage",
  note: "",
  is_deleted,
  updated_at: made,
});

/** The export names a document and its highlight, before Reader lists them or after. */
async function library(listed: "export first" | "Reader first") {
  const run = await fixture(readerOn, true);
  const { vendor, marfa } = run;
  vendor.sources.splice(0, Infinity, {
    user_book_id: 1,
    source: "reader",
    external_id: "doc-1",
    title: "Reader title",
    is_deleted: false,
    updated_at: old,
    highlights: [highlight(11, old)],
  });
  const [source] = vendor.sources;
  const document = vendor.documents.get("doc-1");
  const passage = vendor.documents.get("hi-1");
  if (!source || !document || !passage) throw new Error("no library");
  Object.assign(document, { updated_at: old });
  Object.assign(passage, { notes: "", updated_at: old });
  if (listed === "Reader first") {
    vendor.sources.length = 0;
    await run.once();
    vendor.sources.push(source);
    source.updated_at = now();
  }
  await run.once();
  await run.once();
  return {
    ...run,
    source,
    edit: async (of: typeof document, change: Partial<typeof document>) => {
      Object.assign(of, change, { updated_at: now() });
      await run.once();
    },
    document,
    passage,
    /** The next run reads the whole export, as it does once a day. */
    nextDay: () => {
      const state = marfa.connectorState?.["state"] as {
        identities: { start: string };
      };
      state.identities.start = old;
    },
    problems: () =>
      Object.keys(marfa.problems.get("readwise") ?? {}).filter(
        (key) => !key.startsWith("readwise:reader-adoption:"),
      ),
  };
}

it.each(["export first", "Reader first"] as const)(
  "goes on following Reader once the export gives a highlight a second ID, with the %s",
  async (listed) => {
    const run = await library(listed);
    run.source.highlights = [highlight(11, now(), true), highlight(12, now())];
    run.source.updated_at = now();
    await run.once();
    const [{ id } = { id: "" }] = run.rows("readwise.highlight");
    const held = () => run.marfa.byId(id).properties;
    for (const notes of ["Once", "Twice"]) {
      await run.edit(run.passage, { notes });
      expect(held()).toMatchObject({ note: notes, readwise_id: "12" });
      expect(run.problems()).toEqual([]);
    }
    run.marfa.edit(id, { color: "blue" });
    await run.once();
    expect(run.source.highlights.map(({ color }) => color)).toEqual([
      undefined,
      "blue",
    ]);
  },
);

it("goes on following Reader once the export deletes a document's source and gives it another, and not while it has both", async () => {
  const run = await library("export first");
  const { id } = run.rows("readwise.source")[0] ?? { id: "" };
  const again = {
    ...run.source,
    user_book_id: 2,
    highlights: [highlight(12, now())],
    updated_at: now(),
  };
  run.vendor.sources.push(again);
  run.nextDay();
  await run.edit(run.document, { title: "While it has both" });
  expect(run.problems()).toContain("readwise:reader-import:doc-1");
  Object.assign(run.source, {
    is_deleted: true,
    updated_at: now(),
    highlights: [highlight(11, now(), true)],
  });
  await run.once();
  await run.edit(run.document, { title: "Retitled" });
  await run.edit(run.passage, { notes: "Noted" });
  expect(run.problems()).toEqual([]);
  expect(run.marfa.byId(id).properties).toMatchObject({
    title: "Retitled",
    readwise_id: "2",
  });
  expect(
    run
      .rows("readwise.highlight")
      .filter(({ state }) => state === "active")
      .map(({ properties }) => [properties["note"], properties["readwise_id"]]),
  ).toEqual([["Noted", "12"]]);
});

it("follows Reader again where the claims saved for a document say one of its sources twice", async () => {
  const run = await library("export first");
  const { id } = run.rows("readwise.source")[0] ?? { id: "" };
  run.vendor.sources.push({
    ...run.source,
    user_book_id: 3,
    highlights: [highlight(12, now())],
    updated_at: now(),
  });
  Object.assign(run.source, {
    is_deleted: true,
    updated_at: now(),
    highlights: [highlight(11, now(), true)],
  });
  await run.once();
  const claim = (key: number, source: number) => ({
    natural: `primary:source:${String(key)}`,
    readwiseId: String(source),
  });
  const { identities } = run.marfa.connectorState?.["state"] as {
    identities: { aliases: unknown };
  };
  // The source's own claim, beside the one that a row still under its first key gave.
  identities.aliases = packIdentities(
    {
      "primary:reader-document:doc-1": [claim(1, 1), claim(1, 3), claim(3, 3)],
    },
    "claims",
  );
  await run.edit(run.document, { title: "Retitled" });
  expect(run.problems()).toEqual([]);
  expect(run.marfa.byId(id).properties).toMatchObject({
    title: "Retitled",
    readwise_id: "3",
  });
});

it("keeps one row of a highlight with a second ID where Reader is read and the export isn't", async () => {
  const run = await fixture({}, true);
  const [source] = run.vendor.sources;
  if (!source) throw new Error("no source");
  Object.assign(source, {
    is_deleted: false,
    highlights: [highlight(11, old)],
  });
  await run.once();
  source.highlights = [highlight(11, now(), true), highlight(12, now())];
  run.vendor.fail("down", /GET \/v2\/export/);
  await run.once(readerOn).catch(() => undefined);
  const held = () =>
    run
      .rows("readwise.highlight")
      .filter(({ properties }) => properties["external_id"] === "hi-1")
      .map(({ state, properties }) => [state, properties["canonical_key"]]);
  expect(held()).toEqual([["active", "primary:highlight:11"]]);
  await run.once(readerOn);
  await run.once(readerOn);
  expect(held()).toEqual([["active", "primary:reader-highlight:hi-1"]]);
});

it("keeps one row of a highlight that came back with a second ID before Reader first listed it", async () => {
  const run = await fixture(readerOn, true);
  const { vendor } = run;
  const [source] = vendor.sources;
  if (!source) throw new Error("no source");
  const listsNothing = async () => {
    vendor.fail("unauthorized", /GET \/v3\/list/);
    await run.once().catch(() => undefined);
  };
  Object.assign(source, {
    is_deleted: false,
    highlights: [highlight(11, old)],
  });
  await listsNothing();
  const [{ id } = { id: "" }] = run
    .rows("readwise.highlight")
    .filter(({ properties }) => properties["external_id"] === "hi-1");
  source.highlights = [highlight(11, now(), true), highlight(12, now())];
  await listsNothing();
  expect(run.marfa.byId(id).properties["canonical_key"]).toBe(
    "primary:highlight:12",
  );
  await run.once();
  await run.once();
  expect(
    run
      .rows("readwise.highlight")
      .filter(({ properties }) => properties["external_id"] === "hi-1")
      .map((row) => [row.id, row.state, row.properties["canonical_key"]]),
  ).toEqual([[id, "active", "primary:reader-highlight:hi-1"]]);
  expect(run.marfa.problems.get("readwise")).not.toHaveProperty(
    "readwise:reader-waiting",
  );
});

it.each([
  ["put in the bin", "Keep mine"],
  ["deleted for good", "Keep mine"],
  ["put in the bin", "Take the source's copy"],
  ["deleted for good", "Take the source's copy"],
])(
  "of a highlight %s before Reader first listed it, and with %s, brings in none once it has a second ID, and deletes it in Reader",
  async (how, readwise_returned_highlights) => {
    const run = await fixture(
      { ...readerOn, readwise_returned_highlights },
      true,
    );
    const { marfa, vendor } = run;
    const [source] = vendor.sources;
    if (!source) throw new Error("no source");
    const listsNothing = async () => {
      vendor.fail("unauthorized", /GET \/v3\/list/);
      await run.once().catch(() => undefined);
    };
    Object.assign(source, {
      is_deleted: false,
      highlights: [highlight(11, old)],
    });
    await listsNothing();
    const { id } = marfa.row("primary:highlight:11");
    if (how === "put in the bin") marfa.trash(id);
    else marfa.purgeById(id);
    source.highlights = [highlight(11, now(), true), highlight(12, now())];
    await listsNothing();
    for (let at = 0; at < 3; at++) await run.once();
    expect(
      run
        .rows("readwise.highlight")
        .filter(
          (row) =>
            row.state === "active" && row.properties["external_id"] === "hi-1",
        ),
    ).toEqual([]);
    expect(vendor.documents.has("hi-1")).toBe(false);
    expect(marfa.problems.get("readwise")).not.toHaveProperty(
      "readwise:reader-waiting",
    );
  },
);
