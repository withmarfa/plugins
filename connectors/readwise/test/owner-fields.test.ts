import { describe, expect, it } from "vitest";
import { fixture, readerOn } from "./support.js";

type Run = Awaited<ReturnType<typeof fixture>>;

const now = () => new Date().toISOString();
const passage = "Reader passage";

const exported = {
  "doc-1": {
    readable_title: "A readable title",
    asin: "B0EXAMPLE",
    unique_url: "https://example.com/unique",
    cover_image_url: "https://example.com/cover.png",
    readwise_url: "https://readwise.io/bookreview/1",
  },
  "hi-1": {
    location: 7,
    location_type: "offset",
    color: "blue",
    highlighted_at: "2026-09-01T00:00:00Z",
    readwise_url: "https://readwise.io/open/11",
  },
};
type Id = keyof typeof exported;
/** What the export alone says of each, as a row holds it. */
const kept = {
  "doc-1": exported["doc-1"],
  "hi-1": {
    location: 7,
    location_type: "offset",
    readwise_color: "blue",
    highlighted_at: "2026-09-01T00:00:00Z",
    readwise_url: "https://readwise.io/open/11",
  },
};

/** Reader on, with one highlight to a page of the export, so that a page held back holds back what comes after it. */
async function library(prepare?: (run: Run) => void): Promise<Run> {
  const run = await fixture(readerOn, true, 1);
  const [source] = run.vendor.sources;
  Object.assign(source ?? {}, exported["doc-1"]);
  Object.assign(source?.highlights[0] ?? {}, exported["hi-1"], {
    text: passage,
  });
  prepare?.(run);
  for (let at = 0; at < 3; at++) await run.once();
  return run;
}

function rowOf(run: Run, id: Id | "doc-9") {
  const row = run.marfa.rows.find((one) =>
    String(one.properties["canonical_key"]).endsWith(`:${id}`),
  );
  if (row === undefined) throw new Error("no row");
  return row;
}

const problems = ({ marfa }: Run) =>
  Object.keys(marfa.problems.get("readwise") ?? {});

/** Changes the item in Reader and in the export, and adds a document in Reader and a highlight from Kindle. */
function changeAtTheService({ vendor }: Run, id: Id): void {
  Object.assign(vendor.documents.get(id) ?? {}, {
    ...(id === "doc-1" ? { title: "New title" } : { notes: "New note" }),
    updated_at: now(),
  });
  const [source] = vendor.sources;
  Object.assign(source ?? {}, { updated_at: now() });
  Object.assign(source?.highlights[0] ?? {}, { updated_at: now() });
  vendor.documents.set("doc-9", {
    id: "doc-9",
    category: "article",
    title: "Saved since",
    location: "new",
    updated_at: now(),
  });
  vendor.sources.push({
    user_book_id: 3,
    source: "kindle",
    title: "Later book",
    updated_at: now(),
    highlights: [{ id: 31, text: "Later passage", updated_at: now() }],
  });
}

const ids: Id[] = ["doc-1", "hi-1"];
const fromReader = {
  "doc-1": { title: "New title" },
  "hi-1": { note: "New note" },
};

describe.each(ids)("a person's own fields on %s", (id) => {
  it.each<[string, Record<string, unknown>]>([
    ["a rating", { rating: 4 }],
    ["a field of the owner's own", { shelf_mark: "QA 76" }],
    // Each is what the export says of the other kind.
    [
      "a field the export gives the other kind",
      id === "doc-1" ? { location_type: "mine" } : { asin: "mine" },
    ],
    [
      "several, one of them long",
      { rating: 5, essay: "é".repeat(120_000), tagged_by: ["me"] },
    ],
  ])("%s stays, and everything goes on", async (_, fields) => {
    const run = await library();
    const { id: row } = rowOf(run, id);
    run.marfa.edit(row, fields);
    changeAtTheService(run, id);
    for (let at = 0; at < 4; at++) await run.once();
    expect(run.marfa.byId(row).properties).toMatchObject({
      ...fields,
      ...kept[id],
      ...fromReader[id],
    });
    expect(rowOf(run, "doc-9").properties["title"]).toBe("Saved since");
    expect(run.marfa.row("primary:highlight:31").properties["text"]).toBe(
      "Later passage",
    );
    expect(problems(run)).toEqual([]);

    run.marfa.edit(row, id === "doc-1" ? { title: "Mine" } : { note: "Mine" });
    await run.once();
    await run.once();
    expect(run.vendor.documents.get(id)).toMatchObject(
      id === "doc-1" ? { title: "Mine" } : { notes: "Mine" },
    );
    expect(run.marfa.byId(row).properties).toMatchObject({
      ...fields,
      ...kept[id],
    });

    run.marfa.trash(row);
    await run.once();
    if (id === "hi-1") expect(run.vendor.documents.has(id)).toBe(false);
    expect(problems(run)).toEqual([]);
  });

  it("set while a run reads the item stay", async () => {
    const run = await library();
    const { id: row } = rowOf(run, id);
    changeAtTheService(run, id);
    let edited = false;
    run.marfa.beforeAnswer = () => {
      if (!edited && run.vendor.requests.at(-1)?.includes("/v3/") === true) {
        edited = true;
        run.marfa.edit(row, { rating: 4 });
      }
      return Promise.resolve();
    };
    await run.once();
    run.marfa.beforeAnswer = undefined;
    for (let at = 0; at < 3; at++) await run.once();
    expect(edited).toBe(true);
    expect(run.marfa.byId(row).properties).toMatchObject({
      rating: 4,
      ...kept[id],
      ...fromReader[id],
    });
    expect(problems(run)).toEqual([]);
  });

  it("stay on another type, with one named as the export's own", async () => {
    const kind = id === "doc-1" ? "source" : "highlight";
    const [shown, own] =
      id === "doc-1" ? ["title", "asin"] : ["note", "location"];
    const run = await library(({ marfa }) => {
      marfa.types.set("my.thing", {
        id: "my.thing",
        fields: {
          [shown]: { type: "string" },
          [own]: { type: "string" },
          rating: { type: "number" },
        },
      });
      marfa.mapping.version = 1;
      marfa.mapping.kinds[kind] = {
        enabled: true,
        target_type: "my.thing",
        tier: "feed",
        fields: { [shown]: { from: shown } },
      };
      marfa.saveMapping();
    });
    const { id: row } = rowOf(run, id);
    const standing = problems(run);
    run.marfa.edit(row, { [own]: "mine", rating: 4 });
    changeAtTheService(run, id);
    for (let at = 0; at < 4; at++) await run.once();
    expect(run.marfa.byId(row).properties).toMatchObject({
      [own]: "mine",
      rating: 4,
      ...fromReader[id],
    });
    expect(rowOf(run, "doc-9").properties["title"]).toBe("Saved since");
    expect(problems(run)).toEqual(standing);
  });
});
