import { expect, it } from "vitest";
import { fixture } from "./support.js";
import { sendings } from "./returned-library.js";

const target = "core.highlight";
const string = { type: "string" };

/** Reader is off, and a highlight made in it is on a type that says nothing of where it came from. */
async function library() {
  const run = await fixture();
  const { marfa, vendor } = run;
  marfa.types.set(target, {
    id: target,
    fields: { text: string, note: string, color: string },
  });
  marfa.mapping.version = 1;
  marfa.mapping.kinds["highlight"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
  };
  marfa.saveMapping();
  const [exported] = vendor.sources[0]?.highlights ?? [];
  if (exported === undefined) throw new Error("no highlight");
  exported.url = "https://read.readwise.io/read/hi-1";
  await run.once();
  await run.once();
  const { id } = marfa.row("primary:highlight:11");
  return {
    ...run,
    exported,
    held: () => marfa.byId(id),
    edit: async (properties: Record<string, unknown>) => {
      marfa.edit(id, properties);
      await run.once();
    },
    problems: () =>
      Object.keys(marfa.problems.get("readwise") ?? {}).filter(
        (key) => !key.startsWith("mapping-connection:"),
      ),
  };
}

it("sends the note of a mapped highlight from Reader there, and keeps its edited text in Marfa when Reader gives its own again", async () => {
  const run = await library();
  await run.edit({ note: "Mine" });
  expect(sendings(run.vendor)).toEqual(["PATCH /v3/update/hi-1/"]);
  await run.edit({ text: "My words" });
  expect(sendings(run.vendor)).toEqual(["PATCH /v3/update/hi-1/"]);
  Object.assign(run.exported, {
    text: "Reader passage",
    updated_at: new Date(Date.now() + 60_000).toISOString(),
  });
  await run.once();
  await run.once();
  expect(run.held().properties).toMatchObject({
    text: "My words",
    note: "Mine",
  });
  expect(run.problems()).toEqual([]);
});

it.each([
  ["binned", ["bin"]],
  ["binned, then deleted for good", ["bin", "run", "purge"]],
  ["binned and deleted for good at once", ["bin", "purge"]],
])(
  "deletes a mapped highlight from Reader there once, when it is %s",
  async (_what, steps) => {
    const run = await library();
    const { marfa } = run;
    const { id } = run.held();
    for (const step of steps)
      if (step === "bin") marfa.trash(id);
      else if (step === "purge") marfa.purgeById(id);
      else await run.once();
    await run.once();
    await run.once();
    expect(sendings(run.vendor)).toEqual(["DELETE /v3/delete/hi-1/"]);
    expect(run.vendor.documents.has("hi-1")).toBe(false);
  },
);

it("deletes for good the highlight Readwise says it is, never the document its address names", async () => {
  const run = await library();
  run.exported.url = "https://read.readwise.io/read/doc-1";
  const { id } = run.held();
  run.marfa.trash(id);
  run.marfa.purgeById(id);
  await run.once();
  expect(sendings(run.vendor)).toEqual(["DELETE /v3/delete/hi-1/"]);
  expect(run.vendor.documents.has("doc-1")).toBe(true);
});

it("marks a mapped highlight from Reader in its document again when it leaves the bin", async () => {
  const run = await library();
  const article = run.vendor.documents.get("doc-1");
  if (article === undefined) throw new Error("no document");
  article.html_content = "<p>Reader passage</p>";
  run.marfa.trash(run.held().id);
  await run.once();
  expect(run.vendor.documents.has("hi-1")).toBe(false);
  run.marfa.restore(run.held().id);
  await run.once();
  expect([...run.vendor.documents.values()]).toContainEqual(
    expect.objectContaining({
      category: "highlight",
      parent_id: "doc-1",
      content: "Reader passage",
      notes: "Note",
    }),
  );
});

it.each([
  ["on", "binned", "in the same interval"],
  ["on", "binned", "while the delete waits"],
  ["on", "binned and deleted for good", "in the same interval"],
  ["off", "binned", "in the same interval"],
  ["off", "binned", "while the delete waits"],
  ["off", "binned and deleted for good", "in the same interval"],
])(
  "with Reader %s, deletes a highlight in Reader that was %s, on a type without a color, when Readwise gave it a second ID %s",
  async (reader, how, when) => {
    const run = await fixture({ readwise_reader: reader === "on" }, true);
    const { marfa, vendor } = run;
    marfa.types.set(target, {
      id: target,
      fields: { text: string, note: string },
    });
    marfa.mapping.version = 1;
    marfa.mapping.kinds["highlight"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
    };
    marfa.saveMapping();
    const [source] = vendor.sources;
    const [first] = source?.highlights ?? [];
    if (source === undefined || first === undefined)
      throw new Error("no highlight");
    source.is_deleted = false;
    Object.assign(first, {
      is_deleted: false,
      color: "pink",
      url: "https://read.readwise.io/read/hi-1",
    });
    await run.once();
    await run.once();
    const row = run
      .rows(target)
      .find(({ properties }) => properties["note"] === "Note");
    if (row === undefined) throw new Error("no row");
    marfa.trash(row.id);
    if (how !== "binned") marfa.purgeById(row.id);
    if (when === "while the delete waits") {
      vendor.fail("down", /^DELETE/);
      await run.once();
      expect(vendor.documents.has("hi-1")).toBe(true);
    }
    const updated_at = new Date(Date.now() + 60_000).toISOString();
    source.highlights.push({ ...first, id: 12, updated_at });
    Object.assign(first, { is_deleted: true, updated_at });
    Object.assign(source, { updated_at });
    await run.once();
    await run.once();
    expect(vendor.documents.has("hi-1")).toBe(false);
    expect(
      Object.keys(marfa.problems.get("readwise") ?? {}).filter(
        (key) => key !== "readwise:returned",
      ),
    ).toEqual([]);
  },
);
