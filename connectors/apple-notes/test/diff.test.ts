import { describe, expect, it } from "vitest";
import { largestItem, largestText, sameBody, stepsFrom } from "../src/diff.js";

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
    expect(stepsFrom(list, `${list}\n- [ ] Mallet\n* [ ] Rope`)).toEqual({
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

  it("sets aside how Notes renders Markdown", () => {
    const rendered = "* One\n+ Two\n1) Three\n- [X] Done\n\nCosts 2 \\* 3";
    const typed = "- One\n- Two\n1. Three\n- [x] Done\n\nCosts 2 * 3";
    expect(stepsFrom(rendered, typed)).toEqual({ steps: [] });
    expect(sameBody(rendered, typed)).toBe(true);
  });

  it("sets aside line endings and trailing white space", () => {
    const crlf = held.replace(/\n/gu, "\r\n").replace("tent.", "tent.   ");
    expect(stepsFrom(held, crlf)).toEqual({ steps: [] });
    expect(stepsFrom(crlf, `${crlf}\r\n\r\nAnd the stove.\r\n`)).toEqual({
      steps: [{ kind: "append", text: "And the stove." }],
    });
  });

  it("joins a paragraph's lines as Markdown does", () => {
    expect(
      stepsFrom("One long\nparagraph", "One long paragraph\n\nMore"),
    ).toEqual({ steps: [{ kind: "append", text: "More" }] });
  });

  it("compares Unicode in one normal form and writes it as typed", () => {
    const composed = "Café crème";
    const decomposed = "Café crème";
    expect(stepsFrom(composed, `${decomposed}\n\n日本語 👩‍👩‍👧`)).toEqual({
      steps: [{ kind: "append", text: "日本語 👩‍👩‍👧" }],
    });
  });

  it("leaves lines of tags alone, since tags are written on their own", () => {
    const tagged = `${held}\n\n#camping #summer`;
    expect(stepsFrom(tagged, held)).toEqual({ steps: [] });
    expect(stepsFrom(held, `${held}\n\n#camping\n\nAnd the stove.`)).toEqual({
      steps: [{ kind: "append", text: "And the stove." }],
    });
  });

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
    expect(stepsFrom(held, wanted)).toEqual({ declined: reason });
  });

  it("declines a checklist item with no text", () => {
    const list = "- [ ] Pegs";
    expect(stepsFrom(list, `${list}\n- [ ]`)).toEqual({
      declined: "it adds a checklist item with no text",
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
      declined: "it changes or removes text the note holds",
    });
  });
});
