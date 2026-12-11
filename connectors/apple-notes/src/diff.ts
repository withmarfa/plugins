// How an edit to a note's body in Marfa becomes the writes Notes takes. Notes
// takes text added at the start or the end of a note, and an unchecked
// checklist item added after its last one, and nothing else: the bridge never
// sets a note's text. So the edit is read against the body Notes holds now,
// and any other change is declined.

export type Step =
  | { readonly kind: "prepend"; readonly text: string }
  | { readonly kind: "checklist"; readonly item: string }
  | { readonly kind: "append"; readonly text: string };

export type Reading =
  { readonly steps: readonly Step[] } | { readonly declined: string };

// The bridge's limits on what it adds: 16 KiB of UTF-8 for text, 1,000
// characters for a checklist item.
export const largestText = 16 * 1024;
export const largestItem = 1000;

// What the bridge writes in place of an attachment that holds a file.
const placeholder =
  /\[(?:Image|Drawing|Scanned document|PDF|Audio|Video|Contact|Attachment)(?::[^\]\n]*)?\](?!\()/u;

const checklistLine = /^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/u;
const startsBlock = /^\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>|\||```|~~~)/u;
// A line Notes holds only tags on. Notes writes a tag into the text, so one
// added or removed through the tag route moves such a line, and the body
// leaves them to the tags.
const tagsOnly = /^\s*#[\p{L}\p{N}_-]+(?:\s+#[\p{L}\p{N}_-]+)*\s*$/u;

interface Unit {
  // What the unit says, without what Notes renders its own way.
  readonly key: string;
  readonly first: number;
  readonly last: number;
  readonly checklist: "open" | "done" | undefined;
  readonly item: string;
}

/** The text with every line break as `\n`. */
export function lines(text: string): string[] {
  return text.replace(/\r\n?/gu, "\n").split("\n");
}

const blank = (line: string): boolean => line.trim() === "";

function keyOf(line: string): string {
  let key = line.normalize("NFC").trim();
  const checked = checklistLine.exec(key);
  if (checked !== null)
    key = `- [${checked[1] === " " ? " " : "x"}] ${checked[2] ?? ""}`;
  else
    key = key
      .replace(/^[-*+]\s+/u, "- ")
      .replace(/^\d+[.)]\s+/u, "1. ")
      .replace(/^>\s*/u, "> ");
  return key.replace(/\\([!-/:-@[-`{-~])/gu, "$1").replace(/\s+/gu, " ");
}

// Markdown's blocks, near enough: a blank line ends one, a list item, heading,
// quote, table row or fence starts one, and any other line goes on the one
// before, as a paragraph's soft line break does.
function unitsOf(text: string): Unit[] {
  const units: Unit[] = [];
  let open:
    { key: string; first: number; last: number; item: string } | undefined;
  let checklist: Unit["checklist"];
  const close = (): void => {
    if (open !== undefined) units.push({ ...open, checklist });
    open = undefined;
    checklist = undefined;
  };
  lines(text).forEach((line, at) => {
    if (blank(line) || tagsOnly.test(line)) {
      close();
      return;
    }
    if (open === undefined || startsBlock.test(line)) {
      close();
      const checked = checklistLine.exec(line.normalize("NFC"));
      checklist =
        checked === null ? undefined : checked[1] === " " ? "open" : "done";
      open = {
        key: keyOf(line),
        first: at,
        last: at,
        item: (checked?.[2] ?? "").trim(),
      };
      return;
    }
    open.key = `${open.key} ${keyOf(line)}`;
    open.item = `${open.item} ${line.trim()}`;
    open.last = at;
  });
  close();
  return units;
}

const same = (
  wanted: readonly Unit[],
  from: number,
  held: readonly Unit[],
  start: number,
  end: number,
): boolean => {
  for (let at = start; at < end; at += 1)
    if (wanted[from + at - start]?.key !== held[at]?.key) return false;
  return true;
};

interface Placed {
  readonly before: readonly Unit[];
  readonly items: readonly Unit[];
  readonly after: readonly Unit[];
}

// Where the body Notes holds sits in the edited one: whole, with text before
// and after it, or split after its last checklist item by unchecked items.
function place(
  held: readonly Unit[],
  wanted: readonly Unit[],
): Placed | undefined {
  const n = held.length;
  const lastItem = held.findLastIndex((one) => one.checklist !== undefined);
  for (let start = 0; start + n <= wanted.length; start += 1) {
    if (!same(wanted, start, held, 0, n)) continue;
    const after = wanted.slice(start + n);
    // Unchecked items straight after a checklist that ends the note go onto it.
    const onto = n > 0 && lastItem === n - 1 ? openRun(after) : 0;
    return {
      before: wanted.slice(0, start),
      items: after.slice(0, onto),
      after: after.slice(onto),
    };
  }
  if (lastItem < 0 || lastItem === n - 1) return undefined;
  const split = lastItem + 1;
  for (let start = 0; start + n < wanted.length; start += 1) {
    if (!same(wanted, start, held, 0, split)) continue;
    const run = openRun(wanted.slice(start + split));
    for (let count = 1; count <= run; count += 1) {
      const from = start + split + count;
      if (from + n - split > wanted.length) break;
      if (!same(wanted, from, held, split, n)) continue;
      return {
        before: wanted.slice(0, start),
        items: wanted.slice(start + split, from),
        after: wanted.slice(from + n - split),
      };
    }
  }
  return undefined;
}

function openRun(units: readonly Unit[]): number {
  let count = 0;
  while (units[count]?.checklist === "open") count += 1;
  return count;
}

function why(held: readonly Unit[], wanted: readonly Unit[]): string {
  const keys = new Set(wanted.map((one) => one.key));
  const toggled = held.some(
    (one) =>
      one.checklist !== undefined &&
      !keys.has(one.key) &&
      keys.has(
        one.checklist === "open"
          ? one.key.replace("- [ ]", "- [x]")
          : one.key.replace("- [x]", "- [ ]"),
      ),
  );
  if (toggled) return "it ticks or unticks a checklist item";
  if (held.some((one) => !keys.has(one.key)))
    return "it changes or removes text the note holds";
  return "it adds text inside the note";
}

// The edited lines the units span, with lines of tags only left out.
function textOf(
  wantedLines: readonly string[],
  units: readonly Unit[],
): string {
  const first = units[0];
  const last = units.at(-1);
  if (first === undefined || last === undefined) return "";
  return wantedLines
    .slice(first.first, last.last + 1)
    .filter((line) => !tagsOnly.test(line))
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/^\n+|\n+$/gu, "");
}

// The bridge counts characters as Swift's `String.count` does: by grapheme cluster.
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

export function characters(text: string): number {
  return Array.from(graphemes.segment(text)).length;
}

export function textProblem(text: string): string | undefined {
  if (new TextEncoder().encode(text).length > largestText)
    return `the text it adds is over ${String(largestText / 1024)} KiB, more than Notes takes at once`;
  if (text.includes("\u0000") || text.includes("\uFFFC"))
    return "the text it adds holds a character Notes keeps for attachments";
  return undefined;
}

/** Whether the text holds what Notes writes in place of an attachment. */
export function holdsAttachment(text: string): boolean {
  return placeholder.test(text);
}

/** Whether two bodies say the same once Notes' own rendering is set aside. */
export function sameBody(held: string, wanted: string): boolean {
  const a = unitsOf(held);
  const b = unitsOf(wanted);
  return a.length === b.length && same(b, 0, a, 0, a.length);
}

/**
 * The writes that turn `held`, the body Notes holds, into `wanted`, the body
 * edited in Marfa, in the order they are sent: text before, checklist items,
 * text after. Declined for any edit Notes can't take that way.
 */
export function stepsFrom(held: string, wanted: string): Reading {
  const heldUnits = unitsOf(held);
  const wantedUnits = unitsOf(wanted);
  if (
    heldUnits.length === wantedUnits.length &&
    same(wantedUnits, 0, heldUnits, 0, heldUnits.length)
  )
    return { steps: [] };
  if (holdsAttachment(held) || holdsAttachment(wanted))
    return {
      declined:
        "the note holds an attachment, and Marfa doesn't change the text of a note with attachments",
    };
  const placed = place(heldUnits, wantedUnits);
  if (placed === undefined) return { declined: why(heldUnits, wantedUnits) };
  const wantedLines = lines(wanted);
  const steps: Step[] = [];
  const before = textOf(wantedLines, placed.before);
  if (before !== "") steps.push({ kind: "prepend", text: before });
  for (const one of placed.items) {
    if (one.item === "")
      return { declined: "it adds a checklist item with no text" };
    if (characters(one.item) > largestItem)
      return {
        declined: `it adds a checklist item over ${String(largestItem)} characters`,
      };
    steps.push({ kind: "checklist", item: one.item });
  }
  const after = textOf(wantedLines, placed.after);
  if (after !== "") steps.push({ kind: "append", text: after });
  for (const step of steps) {
    if (step.kind === "checklist") continue;
    const problem = textProblem(step.text);
    if (problem !== undefined) return { declined: problem };
  }
  return { steps };
}

// The words of a body, without the Markdown Notes renders as style, as the
// bridge's read-back compares them.
function wordsOf(text: string): string[] {
  const plain = lines(text)
    .filter((line) => !tagsOnly.test(line) && !/^\s*\|/u.test(line))
    .map((line) =>
      line
        .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
        .replace(/\]\([^)]*\)/gu, "]")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/u, ""),
    )
    .join("\n")
    .normalize("NFC")
    .toLowerCase();
  return plain.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Whether two bodies hold the same words in the same order. */
export function sameWords(held: string, wanted: string): boolean {
  const a = wordsOf(held);
  const b = wordsOf(wanted);
  return a.length === b.length && a.every((word, at) => word === b[at]);
}

/** The body a new note is made with: no lines of tags, which are sent as tags, and no blank lines at either end. */
export function createdText(body: string): string {
  return lines(body)
    .filter((line) => !tagsOnly.test(line))
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/^\n+|\n+$/gu, "");
}
