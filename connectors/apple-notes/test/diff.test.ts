import { describe, expect, it } from "vitest";
import {
  afterStep,
  aside,
  largestItem,
  largestText,
  sameBody,
  stepsFrom,
  stillHeld,
  tagLinesAdded,
} from "../src/diff.js";

const held = [
  "Bring the tent.",
  "",
  "- [ ] Pegs",
  "- [x] Poles",
  "",
  "Ask Sam about the car.",
].join("\n");

describe("stepsFrom", () => {
  it("reads text added at the end as an append", () => {
    expect(stepsFrom(held, `${held}\n\nAnd the stove.`)).toEqual({
      steps: [{ kind: "append", text: "And the stove." }],
    });
  });

  it("reads text added at the start as a prepend", () => {
    expect(stepsFrom(held, `Leave Friday.\n\n${held}`)).toEqual({
      steps: [{ kind: "prepend", text: "Leave Friday." }],
    });
  });

  it("reads an unchecked item after the last one as a checklist item", () => {
    const wanted = held.replace("- [x] Poles", "- [x] Poles\n- [ ] Mallet");
    expect(stepsFrom(held, wanted)).toEqual({
      steps: [{ kind: "checklist", item: "Mallet" }],
    });
  });

  it("reads items after a checklist that ends the note as checklist items", () => {
    const list = "- [ ] Pegs\n- [x] Poles";
    expect(stepsFrom(list, `${list}\n- [ ] Mallet\n- [ ] Rope`)).toEqual({
      steps: [
        { kind: "checklist", item: "Mallet" },
        { kind: "checklist", item: "Rope" },
      ],
    });
  });

  it("orders several changes in one edit: before, items, after", () => {
    const wanted = [
      "Leave Friday.",
      "",
      held.replace("- [x] Poles", "- [x] Poles\n- [ ] Mallet\n- [ ] Rope"),
      "",
      "And the stove.",
    ].join("\n");
    expect(stepsFrom(held, wanted)).toEqual({
      steps: [
        { kind: "prepend", text: "Leave Friday." },
        { kind: "checklist", item: "Mallet" },
        { kind: "checklist", item: "Rope" },
        { kind: "append", text: "And the stove." },
      ],
    });
  });

  it("keeps the person's lines of an added text as they wrote them", () => {
    const added = "## Food\n\n- Rice\n- **Beans**\n\nCheck the *gas*.";
    expect(stepsFrom(held, `${held}\n\n${added}\n\n`)).toEqual({
      steps: [{ kind: "append", text: added }],
    });
  });

  it("adds text to an empty note", () => {
    expect(stepsFrom("", "First line")).toEqual({
      steps: [{ kind: "append", text: "First line" }],
    });
  });

  it("finds nothing to write when the bodies say the same", () => {
    expect(stepsFrom(held, held)).toEqual({ steps: [] });
  });

  it("reads a line typed under the last line as an append", () => {
    expect(stepsFrom("One\n\nTwo", "One\n\nTwo\nThree")).toEqual({
      steps: [{ kind: "append", text: "Three" }],
    });
  });

  it("reads Notes' paragraphs one to a line, blank lines or not", () => {
    const notes = "\nLead one \nLead two\nLead\n\nFirst line";
    expect(sameBody(notes, "Lead one\nLead two\n\nLead\nFirst line")).toBe(
      true,
    );
  });

  it.each([
    ["a bullet", "* One", "- One"],
    ["a number", "1) One", "1. One"],
    ["an escape", "Costs 2 \\* 3", "Costs 2 * 3"],
    ["indentation", "- a\n    - b", "- a\n  - b"],
    ["a tick's case", "- [X] Done", "- [x] Done"],
  ])("tells %s written another way from the same text", (_, held, wanted) => {
    expect(sameBody(held, wanted)).toBe(false);
    expect(stepsFrom(held, wanted)).toEqual({
      declined: expect.stringContaining(
        "changes how text the note holds is written",
      ) as unknown,
    });
  });

  it("sets aside line endings and trailing white space", () => {
    const crlf = held.replace(/\n/gu, "\r\n").replace("tent.", "tent.   ");
    expect(stepsFrom(held, crlf)).toEqual({ steps: [] });
    expect(stepsFrom(crlf, `${crlf}\r\n\r\nAnd the stove.\r\n`)).toEqual({
      steps: [{ kind: "append", text: "And the stove." }],
    });
  });

  it("compares Unicode in one normal form and writes it as typed", () => {
    const composed = "Café crème";
    const decomposed = "Café crème";
    expect(stepsFrom(composed, `${decomposed}\n\n日本語 👩‍👩‍👧`)).toEqual({
      steps: [{ kind: "append", text: "日本語 👩‍👩‍👧" }],
    });
  });

  it("counts a line of tags as text the note holds", () => {
    const tagged = `${held}\n\n#camping #summer`;
    expect(stepsFrom(tagged, held)).toEqual({
      declined: expect.stringContaining("changes or removes") as unknown,
    });
  });

  it.each([
    ["alone", "#urgent"],
    ["inside an append", "And the stove.\n\n#urgent\n\nAnd the pan."],
  ])("declines a line of tags only added %s", (_, added) => {
    expect(stepsFrom(held, `${held}\n\n${added}`)).toEqual({
      declined: expect.stringContaining("line of tags only") as unknown,
    });
  });

  it("sends a tag inside a line of other text", () => {
    expect(stepsFrom(held, `${held}\n\nAsk about #camping`)).toEqual({
      steps: [{ kind: "append", text: "Ask about #camping" }],
    });
  });

  // Each of these is what the live check saw Notes store in another form.
  it.each([
    ["a divider", "---"],
    ["a setext heading", "Title\n==="],
    ["a star bullet", "* One"],
    ["a plus bullet", "+ One"],
    ["a number with a parenthesis", "1) One"],
    ["a capital tick", "- [X] Done"],
    ["a star checklist item", "* [ ] Rope"],
    ["bare brackets", "[ ] Rope"],
    ["an indented line", "  Indented"],
    ["a nested item", "- a\n  - b"],
    ["a tab", "\tTabbed"],
    ["a lone star", "Costs 2 * 3"],
    ["an underscore", "snake_case"],
    ["inline code", "Run `ls`"],
    ["an angle bracket", "A < B"],
    ["a bare link", "See https://example.com"],
    ["an image", "![cat](https://example.com/cat.png)"],
    ["a trailing backslash", "Hard\\\nbreak"],
  ])("declines %s, which Notes stores another way", (_, added) => {
    expect(stepsFrom(held, `${held}\n\n${added}`)).toEqual({
      declined: expect.stringContaining("Notes would store") as unknown,
    });
  });

  // Each of these is what the live check saw Notes store as it was sent.
  it.each([
    ["a table", "| a | b |\n| --- | --- |\n| 1 | 2 |"],
    ["an emoji line", "Emoji \u{1F469}\u200D\u{1F469}\u200D\u{1F467} line"],
    [
      "a link, bold and an escape",
      "Costs 2 \\* 3 and [site](https://example.com) and **bold**",
    ],
    ["a heading", "## Heading"],
    ["a quote", "> quote"],
    ["a numbered list", "1. one\n2. two"],
    ["a checklist item first", "- [ ] Item\n\nMore"],
    ["a fenced block", "```\ncode_line < x\n```"],
    ["struck and italic text", "~~gone~~ and *it*"],
    ["plain punctuation", "Price: $5 #1 50% 3+4=7 a|b & c"],
  ])("sends %s as written", (_, added) => {
    expect(stepsFrom(held, `${held}\n\n${added}`)).toEqual({
      steps: [{ kind: "append", text: added }],
    });
  });

  it.each([
    ["Markdown", "**Rope**"],
    ["an underscore", "tent_pegs"],
  ])(
    "declines a checklist item holding %s, which Notes keeps as plain text",
    (_, item) => {
      const list = "- [ ] Pegs";
      expect(stepsFrom(list, `${list}\n- [ ] ${item}`)).toEqual({
        declined: expect.stringContaining("Notes would store") as unknown,
      });
    },
  );

  it.each([
    [
      "text added inside",
      held.replace("Ask Sam", "Pack food.\n\nAsk Sam"),
      "it adds text inside the note",
    ],
    [
      "changed text",
      held.replace("the car", "the van"),
      "it changes or removes text the note holds",
    ],
    [
      "a removed line",
      held.replace("Bring the tent.\n\n", ""),
      "it changes or removes text the note holds",
    ],
    [
      "a ticked item",
      held.replace("- [ ] Pegs", "- [x] Pegs"),
      "it ticks or unticks a checklist item",
    ],
    [
      "an unticked item",
      held.replace("- [x] Poles", "- [ ] Poles"),
      "it ticks or unticks a checklist item",
    ],
    [
      "a checked item added",
      held.replace("- [x] Poles", "- [x] Poles\n- [x] Mallet"),
      "it adds text inside the note",
    ],
    ["an empty body", "", "it changes or removes text the note holds"],
  ])("declines %s", (_, wanted, reason) => {
    expect(stepsFrom(held, wanted)).toEqual({
      declined: expect.stringContaining(reason) as unknown,
    });
  });

  it("declines a checklist item with no text", () => {
    const list = "- [ ] Pegs";
    expect(stepsFrom(list, `${list}\n- [ ]`)).toEqual({
      declined: expect.stringContaining("Notes would store") as unknown,
    });
  });

  it("declines any edit of a note that holds an attachment", () => {
    const withImage = `${held}\n\n[Image: IMG_0001.jpeg]`;
    expect(stepsFrom(withImage, `${withImage}\n\nMore`)).toMatchObject({
      declined: expect.stringContaining("attachment") as unknown,
    });
    expect(stepsFrom(held, `${held}\n\n[Drawing]`)).toMatchObject({
      declined: expect.stringContaining("attachment") as unknown,
    });
  });

  it("takes a Markdown link that looks like a placeholder", () => {
    expect(
      stepsFrom(held, `${held}\n\n[PDF](https://example.com/a.pdf)`),
    ).toEqual({
      steps: [{ kind: "append", text: "[PDF](https://example.com/a.pdf)" }],
    });
  });

  it("declines text over the bridge's limits", () => {
    expect(
      stepsFrom(held, `${held}\n\n${"a".repeat(largestText + 1)}`),
    ).toEqual({
      declined:
        "the text it adds is over 16 KiB, more than Notes takes at once",
    });
    expect(stepsFrom(held, `${held}\n\nA\u0000B`)).toMatchObject({
      declined: expect.stringContaining("attachments") as unknown,
    });
    const list = "- [ ] Pegs";
    expect(
      stepsFrom(list, `${list}\n- [ ] ${"a".repeat(largestItem + 1)}`),
    ).toEqual({
      declined: "it adds a checklist item over 1000 characters",
    });
  });

  it("counts an item's characters as the bridge does, by grapheme", () => {
    const list = "- [ ] Pegs";
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    expect(
      stepsFrom(list, `${list}\n- [ ] ${family.repeat(largestItem)}`),
    ).toEqual({
      steps: [{ kind: "checklist", item: family.repeat(largestItem) }],
    });
  });

  it("declines an edit made against a body Notes has changed since", () => {
    const before = "Bring the tent.";
    const changedInNotes = "Bring the tent.\n\nFrom my phone.";
    expect(stepsFrom(changedInNotes, `${before}\n\nFrom Marfa.`)).toEqual({
      declined: expect.stringContaining(
        "it changes or removes text the note holds",
      ) as unknown,
    });
  });
});

describe("afterStep", () => {
  it("says what Notes holds once a step lands", () => {
    const list = "Shop\n\n- [ ] Milk\n\nThanks";
    expect(afterStep(list, { kind: "checklist", item: "Eggs" })).toBe(
      "Shop\n\n- [ ] Milk\n- [ ] Eggs\n\nThanks",
    );
    expect(afterStep("Body", { kind: "prepend", text: "Lead" })).toBe(
      "Lead\n\nBody",
    );
    expect(afterStep("Body", { kind: "append", text: "End" })).toBe(
      "Body\n\nEnd",
    );
    expect(afterStep("Body", { kind: "checklist", item: "First" })).toBe(
      "Body\n\n- [ ] First",
    );
  });
});

describe("tagLinesAdded", () => {
  it("names the line of the tag a write added", () => {
    expect(tagLinesAdded("First", "First\n\n#food", "food")).toEqual(["#food"]);
    expect(tagLinesAdded("First\n\n#food", "First\n\n#food", "food")).toEqual(
      [],
    );
  });

  it("is undefined where the write changed anything else", () => {
    expect(tagLinesAdded("First", "First\n\n#home", "food")).toBeUndefined();
    expect(
      tagLinesAdded("First", "First\n\n#food #home", "food"),
    ).toBeUndefined();
    expect(tagLinesAdded("First", "Second\n\n#food", "food")).toBeUndefined();
    expect(tagLinesAdded("First", "#food", "food")).toBeUndefined();
  });
});

describe("aside", () => {
  it("sets aside an own line the base doesn't hold, the last first", () => {
    expect(aside("First\n\n#food", "First", ["#food"])).toBe("First\n");
    expect(aside("#food\n\nFirst\n\n#food", "#food\n\nFirst", ["#food"])).toBe(
      "#food\n\nFirst\n",
    );
  });

  it("keeps an own line the base holds as often", () => {
    expect(aside("First\n\n#food", "First\n\n#food", ["#food"])).toBe(
      "First\n\n#food",
    );
  });
});

describe("stillHeld", () => {
  it("keeps each own line as often as the body holds it", () => {
    expect(stillHeld("First\n\n#food", ["#food", "#food", "#home"])).toEqual([
      "#food",
    ]);
  });
});
