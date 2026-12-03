import { describe, expect, it } from "vitest";
import {
  choiceSeen,
  epochOf,
  mergeFavorite,
  mergeTags,
  refusalOf,
  tagChoiceOf,
  vendorTagsOf,
  writtenMarks,
} from "../src/tags.js";

const set = (...tags: string[]): Set<string> => new Set(tags);
const agreedOf =
  (...tags: string[]) =>
  (tag: string): boolean =>
    tags.includes(tag);
const sorted = (tags: Set<string>): string[] => [...tags].sort();

describe("mergeTags", () => {
  it("takes the union where nothing was agreed, removing nothing", () => {
    expect(sorted(mergeTags(set("a"), set("b"), undefined, false))).toEqual([
      "a",
      "b",
    ]);
    expect(sorted(mergeTags(set(), set("b"), undefined, false))).toEqual(["b"]);
  });

  it("keeps a tag added on either side", () => {
    const merged = mergeTags(
      set("a", "v"),
      set("a", "m"),
      agreedOf("a"),
      false,
    );
    expect(sorted(merged)).toEqual(["a", "m", "v"]);
  });

  it("removes a tag one side removed only where the other holds it as agreed", () => {
    // The vendor removed "a"; Marfa removed "b"; both were agreed.
    const merged = mergeTags(set("b"), set("a"), agreedOf("a", "b"), false);
    expect(sorted(merged)).toEqual([]);
    // "m" was never agreed, so the vendor's lacking it removes nothing.
    expect(
      sorted(mergeTags(set("a"), set("a", "m"), agreedOf("a"), false)),
    ).toEqual(["a", "m"]);
  });

  it("is the same again after its own result lands", () => {
    const vendor = set("a", "v");
    const agreed = agreedOf("a", "b");
    const once = mergeTags(vendor, set("a", "b", "m"), agreed, false);
    expect(sorted(mergeTags(vendor, once, agreed, false))).toEqual(
      sorted(once),
    );
  });

  it("keeps every vendor tag where Marfa may not change the vendor", () => {
    // Marfa removed "a" and added "m": "a" is put back, "m" stays.
    expect(sorted(mergeTags(set("a"), set("m"), agreedOf("a"), true))).toEqual([
      "a",
      "m",
    ]);
    // The vendor removed "a": it goes from Marfa.
    expect(sorted(mergeTags(set(), set("a"), agreedOf("a"), true))).toEqual([]);
  });

  it("tells tags apart by case, as both sides hold them", () => {
    expect(
      sorted(mergeTags(set("Case"), set("case"), agreedOf("case"), false)),
    ).toEqual(["Case"]);
  });
});

describe("mergeFavorite", () => {
  it("follows the side that changed, and a union where nothing was agreed", () => {
    expect(mergeFavorite(true, false, undefined, false)).toBe(true);
    expect(mergeFavorite(true, false, true, false)).toBe(false);
    expect(mergeFavorite(true, false, false, false)).toBe(true);
    expect(mergeFavorite(false, true, true, false)).toBe(false);
    expect(mergeFavorite(false, true, false, false)).toBe(true);
  });

  it("keeps the vendor's favorite where Marfa may not change the vendor", () => {
    expect(mergeFavorite(true, false, true, true)).toBe(true);
    expect(mergeFavorite(false, true, false, true)).toBe(true);
    expect(mergeFavorite(false, true, true, true)).toBe(false);
  });
});

describe("refusalOf", () => {
  it("refuses what Marfa would not hold as a tag", () => {
    expect(refusalOf("favorite")).toContain("favorite");
    expect(refusalOf("conflicted-copy")).toContain("conflicted-copy");
    expect(refusalOf("  ")).toBe("is blank");
    expect(refusalOf(".")).toBeDefined();
    expect(refusalOf("..")).toBeDefined();
    expect(refusalOf("x".repeat(129))).toContain("128");
    expect(refusalOf("x".repeat(128))).toBeUndefined();
    expect(refusalOf("._")).toBeUndefined();
    expect(refusalOf("Favorite")).toBeUndefined();
  });
});

describe("tagChoiceOf", () => {
  it("takes the defaults where the mapping says nothing", () => {
    expect(tagChoiceOf({ tags: true, favorite: true }, undefined, 0)).toEqual({
      tags: "marfa",
      favorite: true,
      sends: true,
      since: 0,
    });
    expect(tagChoiceOf({ tags: true }, {}, 3)).toEqual({
      tags: "marfa",
      favorite: false,
      sends: true,
      since: 3,
    });
    expect(tagChoiceOf({}, { tags: "marfa" }, 0)).toBeUndefined();
  });

  it("follows the owner's choice", () => {
    expect(
      tagChoiceOf(
        { tags: true, favorite: true },
        { tags: { field: "labels" } },
        1,
      ),
    ).toMatchObject({ tags: { field: "labels" }, favorite: true });
    expect(
      tagChoiceOf({ tags: true, favorite: true }, { tags: "none" }, 1),
    ).toMatchObject({ tags: "none", favorite: true });
    expect(
      tagChoiceOf(
        { tags: true, favorite: true },
        {
          tags: "none",
          favorite: false,
        },
        1,
      ),
    ).toBeUndefined();
  });

  it("sends nothing for a kind that moves only in", () => {
    expect(
      tagChoiceOf({ tags: true, direction: "in" }, undefined, 0)?.sends,
    ).toBe(false);
    expect(
      tagChoiceOf({ tags: true, direction: "out" }, undefined, 0)?.sends,
    ).toBe(true);
  });

  it("marks each choice and the version since which it was seen apart, for the union a change starts from", () => {
    const marks = new Set(
      [
        { tags: "marfa", favorite: true, since: 0 },
        { tags: "marfa", favorite: false, since: 0 },
        { tags: { field: "labels" }, favorite: true, since: 0 },
        { tags: "none", favorite: true, since: 0 },
        { tags: "marfa", favorite: true, since: 1 },
      ].map((choice) =>
        epochOf({ ...choice, sends: true } as Parameters<typeof epochOf>[0]),
      ),
    );
    expect(marks.size).toBe(5);
    expect(
      writtenMarks({
        tags: { field: "labels" },
        favorite: true,
        sends: true,
        since: 0,
      }),
    ).toEqual(["@tags:labels", "@favorite"]);
    expect(
      writtenMarks({ tags: "none", favorite: false, sends: true, since: 0 }),
    ).toEqual([]);
  });
});

describe("choiceSeen", () => {
  const marfa = {
    tags: "marfa",
    favorite: true,
    sends: true,
    since: 0,
  } as const;

  it("keeps when the choice was first seen while it stays the same", () => {
    const first = choiceSeen(marfa, undefined, 4);
    expect(first.since).toBe(4);
    expect(choiceSeen({ ...marfa, since: 9 }, first, 9)).toBe(first);
  });

  it("starts again at this version when the choice changes, or goes and comes back", () => {
    const first = choiceSeen(marfa, undefined, 0);
    const off = choiceSeen(undefined, first, 2);
    expect(off.since).toBe(2);
    expect(off.choice).not.toBe(first.choice);
    const back = choiceSeen(marfa, off, 3);
    expect(back).toEqual({ choice: first.choice, since: 3 });
    expect(choiceSeen({ ...marfa, favorite: false }, back, 5).since).toBe(5);
  });
});

describe("vendorTagsOf", () => {
  const choice = {
    tags: "marfa",
    favorite: true,
    sends: true,
    since: 0,
  } as const;

  it("reads each member the entry gives, and leaves out one it does not", () => {
    expect(vendorTagsOf({}, choice)).toBeUndefined();
    expect(vendorTagsOf({ favorite: true }, choice)).toEqual({
      favorite: true,
    });
    const tagsOnly = vendorTagsOf({ tags: ["a"] }, choice);
    expect(tagsOnly?.favorite).toBeUndefined();
    expect([...(tagsOnly?.tags?.landable ?? [])]).toEqual(["a"]);
  });

  it("keeps out what Marfa refuses, naming why", () => {
    const read = vendorTagsOf(
      {
        tags: ["a", "favorite", "conflicted-copy", "x".repeat(143)],
        favorite: false,
      },
      choice,
    );
    expect([...(read?.tags?.landable ?? [])]).toEqual(["a"]);
    expect([...(read?.tags?.refused.keys() ?? [])]).toHaveLength(3);
  });
});
