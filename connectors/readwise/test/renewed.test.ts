import { describe, expect, it } from "vitest";
import { fixture, readerOn } from "./support.js";

const long = "2026-01-01T00:00:00Z";
const take = { readwise_returned_highlights: "Take the source's copy" };
const now = () => new Date().toISOString();

interface Look {
  note: string;
  color: string;
  tags: string[];
}
const none: Look = { note: "", color: "", tags: [] };

/** A library with one highlight from Reader, which looks as given in Reader, Readwise and Marfa. */
async function library(
  before: Look,
  settings: Record<string, unknown> = {},
  mapped?: string[],
) {
  const run = await fixture({ ...take, ...settings }, true);
  const { vendor, marfa } = run;
  const [source] = vendor.sources;
  const document = vendor.documents.get("hi-1");
  if (source === undefined || document === undefined)
    throw new Error("no library");
  vendor.sources.splice(1);
  const looks = ({ note, color, tags }: Look, at: string) => {
    Object.assign(document, {
      notes: note,
      tags: Object.fromEntries(tags.map((name) => [name, { name }])),
      updated_at: at,
    });
    return {
      note,
      color,
      tags: tags.map((name) => ({ name })),
      updated_at: at,
    };
  };
  source.is_deleted = false;
  source.highlights = [
    {
      id: 11,
      external_id: "hi-1",
      text: "Reader passage",
      created_at: long,
      highlighted_at: long,
      is_deleted: false,
      ...looks(before, long),
    },
  ];
  Object.assign(document, { created_at: long });
  Object.assign(vendor.documents.get("doc-1") ?? {}, {
    created_at: long,
    updated_at: long,
  });
  if (mapped !== undefined) {
    marfa.types.set("my.quote", {
      id: "my.quote",
      fields: Object.fromEntries(
        mapped.map((name) => [name, { type: "string" }]),
      ),
    });
    marfa.mapping.version = 1;
    marfa.mapping.kinds["highlight"] = {
      enabled: true,
      target_type: "my.quote",
      tier: "feed",
      fields: Object.fromEntries(mapped.map((name) => [name, { from: name }])),
    };
    marfa.saveMapping();
  }
  await run.once();
  await run.once();
  const live = () => {
    const one = source.highlights.find(({ is_deleted }) => !is_deleted);
    if (one === undefined) throw new Error("no live highlight");
    return one;
  };
  const rows = () =>
    run.rows(mapped === undefined ? "readwise.highlight" : "my.quote");
  const [row] = rows();
  if (row === undefined) throw new Error("no row");
  const { id } = row;
  return {
    ...run,
    id,
    document,
    live,
    /** Reader's highlight gets this look, and Readwise a new ID for it. */
    renew: (look: Look) => {
      const old = live();
      const at = now();
      const fresh = { ...old, id: old.id + 1, ...looks(look, at) };
      Object.assign(old, { is_deleted: true, updated_at: at });
      source.highlights.push(fresh);
    },
    look: (): Look => {
      const { properties } = marfa.byId(id);
      return {
        note: (properties["note"] ?? "") as string,
        color: (properties["color"] ?? "") as string,
        tags: [...(marfa.tags.get(id) ?? [])].sort(),
      };
    },
    states: () => rows().map((one) => [one.id, one.state]),
  };
}

type Library = Awaited<ReturnType<typeof library>>;

const full: Look = { note: "Note", color: "blue", tags: ["old"] };
const readers = [
  ["off", {}, {}],
  ["on", readerOn, readerOn],
  ["just turned on", {}, readerOn],
] as const;

describe.each(readers)("with Reader %s", (_, first, later) => {
  const settled = async (run: Library) => {
    for (let at = 0; at < 3; at++) await run.once(later);
  };

  it.each<[string, Look, Look]>([
    ["a changed note", full, { ...full, note: "Written in Reader" }],
    ["an added note", none, { ...none, note: "Written in Reader" }],
    ["a cleared note", full, { ...full, note: "" }],
    ["a changed color", full, { ...full, color: "pink" }],
    ["an added color", none, { ...none, color: "pink" }],
    ["a changed tag", full, { ...full, tags: ["fresh"] }],
    ["an added tag", none, { ...none, tags: ["fresh"] }],
    ["a cleared tag", full, { ...full, tags: [] }],
  ])(
    "takes %s from the copy under a new Highlights ID",
    async (_change, before, after) => {
      const run = await library(before, first);
      expect(run.look()).toEqual(before);
      run.renew(after);
      await settled(run);
      expect(run.look()).toEqual(after);
      expect(run.states()).toEqual([[run.id, "active"]]);
      expect(run.vendor.writes).toEqual([]);
      const note = `${after.note} and more`.trim();
      run.marfa.edit(run.id, { note });
      await run.once(later);
      expect(run.document.notes).toBe(note);
    },
  );

  const theirs: Look = { note: "Reader", color: "pink", tags: ["fresh"] };
  it.each<["Marfa" | "Reader", Look]>([
    ["Marfa", { note: "Marfa", color: "green", tags: ["fresh", "mine"] }],
    ["Reader", { ...theirs, tags: ["fresh", "mine"] }],
  ])(
    "lets the later change win where %s has it, and keeps both sides' tags",
    async (side, after) => {
      const run = await library(full, first);
      run.renew(theirs);
      if (side === "Marfa")
        run.marfa.advance(Date.now() + 60_000 - run.marfa.time);
      run.marfa.edit(run.id, { note: "Marfa", color: "green" });
      run.marfa.setTags(run.id, ["old", "mine"]);
      await settled(run);
      expect(run.look()).toEqual(after);
      expect(run.document.notes).toBe(after.note);
      expect(Object.keys(run.document.tags ?? {}).sort()).toEqual(after.tags);
      expect(run.live().color).toBe(after.color);
    },
  );

  it("sends a color set in Marfa meanwhile to a copy without one", async () => {
    const run = await library(none, first);
    run.renew(none);
    run.marfa.edit(run.id, { color: "blue" });
    await settled(run);
    expect(run.look().color).toBe("blue");
    expect(run.live().color).toBe("blue");
  });

  it.each<[string, Look, Look]>([
    ["a color that the copy lacks", { ...none, color: "blue" }, none],
    ["what the copy has", full, { note: "R", color: "pink", tags: ["fresh"] }],
  ])(
    "restores a highlight binned before a run read its new ID with %s",
    async (what, before, copy) => {
      const run = await library(none, first);
      const { note, color, tags } = before;
      run.marfa.edit(run.id, { note, color });
      run.marfa.setTags(run.id, tags);
      await run.once(first);
      expect(run.look()).toEqual(before);
      Object.assign(run.vendor.documents.get("doc-1") ?? {}, {
        html_content: "<p>Reader passage</p>",
      });
      run.renew(copy);
      run.marfa.trash(run.id);
      await run.once(later);
      expect(run.vendor.documents.has("hi-1")).toBe(false);
      run.marfa.restore(run.id);
      await settled(run);
      const after = what === "what the copy has" ? copy : before;
      expect(run.look()).toEqual(after);
      expect(run.live().color).toBe(after.color);
    },
  );
});

it.each([
  ["off", {}],
  ["just turned on", readerOn],
])(
  "keeps a color that the copy lacks, with Reader %s, until either side changes it",
  async (_, later) => {
    const run = await library(none);
    run.marfa.edit(run.id, { color: "blue" });
    await run.once();
    run.renew(none);
    await run.once(later);
    await run.once(later);
    expect(run.look().color).toBe("blue");
    expect(run.live().color).toBe("");
    run.marfa.edit(run.id, { color: "green" });
    await run.once(later);
    expect(run.live().color).toBe("green");
    Object.assign(run.live(), { color: "pink", updated_at: now() });
    await run.once(later);
    expect(run.look().color).toBe("pink");
  },
);

it("takes a favorite that the copy has, and keeps one that it lacks", async () => {
  const run = await library(none);
  for (const is_favorite of [true, false]) {
    run.renew(none);
    Object.assign(run.live(), { is_favorite });
    await run.once();
    await run.once();
    expect(run.look().tags).toEqual(["favorite"]);
  }
});

it("takes a changed note where the highlights are on a type without the IDs", async () => {
  const run = await library(full, {}, ["text", "note"]);
  run.renew({ ...full, note: "Written in Reader" });
  await run.once();
  await run.once();
  expect(run.marfa.byId(run.id)).toMatchObject({
    state: "active",
    properties: { note: "Written in Reader" },
  });
});
