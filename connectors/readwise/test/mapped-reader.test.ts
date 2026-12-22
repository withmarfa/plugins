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
    other.properties["canonical_key"] = "primary:source:77";
    const made = await mapped();
    made.marfa.rows.push(other);
    await expect(made.once()).rejects.toThrow("holds its natural key");
    expect(problems(made)).toContain("held-key:primary:source:2");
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
});
