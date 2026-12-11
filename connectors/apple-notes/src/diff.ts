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

// How Notes renders a checklist item, in the body it reads and after the
// checklist route adds one.
const checklistLine = /^\s*- \[[ x]\] /u;
const openItem = /^- \[ \] (.+)$/u;
const tagsOnly = /^\s*#[\p{L}\p{N}_-]+(?:\s+#[\p{L}\p{N}_-]+)*\s*$/u;

// Notes renders a paragraph's soft line break as a line of its own, and puts a
// blank line between paragraphs or not, so a unit is one line that holds text.
interface Unit {
  readonly key: string;
  readonly line: number;
  readonly checklist: boolean;
}

/** The text with every line break as `\n`. */
export function lines(text: string): string[] {
  return text.replace(/\r\n?/gu, "\n").split("\n");
}

function unitsOf(text: string): Unit[] {
  const units: Unit[] = [];
  lines(text).forEach((line, at) => {
    const key = line.normalize("NFC").trimEnd();
    if (key.trim() === "") return;
    units.push({ key, line: at, checklist: checklistLine.test(key) });
  });
  return units;
}

// What a line says once how it is written is set aside: a bullet, a number,
// a tick's case, an escape or spacing. Only to explain a decline.
function looseKey(key: string): string {
  return key
    .trim()
    .replace(/^[-*+]\s+\[([ xX])\]\s*/u, (_, tick: string) =>
      tick === " " ? "- [ ] " : "- [x] ",
    )
    .replace(/^[-*+]\s+(?!\[)/u, "- ")
    .replace(/^\d+[.)]\s+/u, "1. ")
    .replace(/^>\s*/u, "> ")
    .replace(/\\([!-/:-@[-`{-~])/gu, "$1")
    .replace(/\s+/gu, " ");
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
  const lastItem = held.findLastIndex((one) => one.checklist);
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
  while (units[count] !== undefined && openItem.test(units[count]?.key ?? ""))
    count += 1;
  return count;
}

const ticked = (key: string): string =>
  key.replace(/^(\s*- \[)([ x])\]/u, (_, start: string, tick: string) =>
    tick === " " ? `${start}x]` : `${start} ]`,
  );

function why(held: readonly Unit[], wanted: readonly Unit[]): string {
  const keys = new Set(wanted.map((one) => one.key));
  const loose = new Set(wanted.map((one) => looseKey(one.key)));
  const gone = held.filter((one) => !keys.has(one.key));
  if (gone.some((one) => one.checklist && keys.has(ticked(one.key))))
    return "it ticks or unticks a checklist item";
  if (gone.some((one) => loose.has(looseKey(one.key))))
    return "it changes how text the note holds is written, such as a bullet, a number, an escape or indentation";
  if (gone.length > 0) return "it changes or removes text the note holds";
  return "it adds text inside the note";
}

// The edited lines the units span.
function textOf(
  wantedLines: readonly string[],
  units: readonly Unit[],
): string {
  const first = units[0];
  const last = units.at(-1);
  if (first === undefined || last === undefined) return "";
  return wantedLines
    .slice(first.line, last.line + 1)
    .map((line) => line.trimEnd())
    .join("\n");
}

// The bridge counts characters as Swift's `String.count` does: by grapheme cluster.
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

export function characters(text: string): number {
  return Array.from(graphemes.segment(text)).length;
}

function textProblem(text: string): string | undefined {
  if (new TextEncoder().encode(text).length > largestText)
    return `the text it adds is over ${String(largestText / 1024)} KiB, more than Notes takes at once`;
  if (text.includes("\u0000") || text.includes("￼"))
    return "the text it adds holds a character Notes keeps for attachments";
  return undefined;
}

/** Whether the text holds what Notes writes in place of an attachment. */
export function holdsAttachment(text: string): boolean {
  return placeholder.test(text);
}

// What Notes was seen to store in another form than the Markdown it was sent:
// escaped, restyled, re-indented or dropped. Only the forms the live check saw
// kept as sent pass, and each write is checked against the body it left.
const unsafe = /[*_`<>[\]\\]|https?:\/\/|www\./iu;
const link = /\[((?:[^[\]\\]|\\.)*)\]\(https?:\/\/[^\s()]+\)/gu;

function storedOtherwise(line: string): boolean {
  if (/^\s/u.test(line) || /^[\s=+*_-]+$/u.test(line)) return true;
  if (/^(?:\+|\d+\))\s/u.test(line)) return true;
  const text = line
    .replace(/^(?:- \[[ x]\] |- |\d+\. |#{1,6} |> )/u, "")
    .replace(/\\[!-/:-@[-`{-~]/gu, "e");
  if (text.includes("![")) return true;
  const plain = text
    .replace(link, "$1")
    .replace(/\*\*(\S(?:.*?\S)?)\*\*/gu, "$1")
    .replace(/~~(\S(?:.*?\S)?)~~/gu, "$1")
    .replace(/\*(\S(?:[^*]*?\S)?)\*/gu, "$1");
  return unsafe.test(plain);
}

const otherwise =
  "it adds Markdown that Notes would store in another form, such as a star bullet, an underscore, an angle bracket, a bare link or an indented line";

/** Why Notes would not store this text as it is written, added to a note or making one; undefined where it would. */
export function addedProblem(text: string): string | undefined {
  let fenced = false;
  for (const line of lines(text)) {
    if (line.trim() === "") continue;
    if (/^```[^`]*$/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (tagsOnly.test(line))
      return "it adds a line of tags only, which Notes would keep as plain text, not as tags";
    if (storedOtherwise(line)) return otherwise;
  }
  if (fenced) return otherwise;
  return textProblem(text);
}

// The checklist route takes plain text, which Notes renders with Markdown's
// characters escaped.
function itemProblem(item: string): string | undefined {
  if (unsafe.test(item) || /[#~]/u.test(item)) return otherwise;
  if (characters(item) > largestItem)
    return `it adds a checklist item over ${String(largestItem)} characters`;
  return undefined;
}

/** Whether two bodies hold the same text, setting aside line endings, blank lines and spaces at the ends of lines. */
export function sameBody(held: string, wanted: string): boolean {
  const a = unitsOf(held);
  const b = unitsOf(wanted);
  return a.length === b.length && same(b, 0, a, 0, a.length);
}

function counts(units: readonly Unit[]): Map<string, number> {
  const seen = new Map<string, number>();
  for (const one of units) seen.set(one.key, (seen.get(one.key) ?? 0) + 1);
  return seen;
}

/**
 * The lines of tags only, naming `tag` alone, that a write adding `tag` put
 * into `before` to make `after`; undefined where it changed anything else.
 */
export function tagLinesAdded(
  before: string,
  after: string,
  tag: string,
): string[] | undefined {
  const had = counts(unitsOf(before));
  const added: string[] = [];
  for (const one of unitsOf(after)) {
    const left = had.get(one.key) ?? 0;
    if (left > 0) {
      had.set(one.key, left - 1);
      continue;
    }
    const named = one.key.match(/#[\p{L}\p{N}_-]+/gu) ?? [];
    if (
      !tagsOnly.test(one.key) ||
      named.some((name) => name.slice(1).toLowerCase() !== tag.toLowerCase())
    )
      return undefined;
    added.push(one.key);
  }
  return sameBody(before, aside(after, before, added)) ? added : undefined;
}

/** Each of `own` that `body` holds, as often as it holds it. */
export function stillHeld(body: string, own: readonly string[]): string[] {
  const left = counts(unitsOf(body));
  return own.filter((line) => {
    const count = left.get(line) ?? 0;
    left.set(line, count - 1);
    return count > 0;
  });
}

/** `held` without each of the `own` lines it holds more often than `base`, the last first. */
export function aside(
  held: string,
  base: string,
  own: readonly string[],
): string {
  const extra = counts(unitsOf(held));
  for (const [key, count] of counts(unitsOf(base)))
    extra.set(key, (extra.get(key) ?? 0) - count);
  const kept = lines(held);
  for (const line of own) {
    if ((extra.get(line) ?? 0) <= 0) continue;
    const at = kept.findLastIndex(
      (one) => one.normalize("NFC").trimEnd() === line,
    );
    if (at === -1) continue;
    kept.splice(at, 1);
    extra.set(line, (extra.get(line) ?? 0) - 1);
  }
  return kept.join("\n");
}

/** The body Notes holds once the step lands on `held`. */
export function afterStep(held: string, step: Step): string {
  if (step.kind === "prepend") return `${step.text}\n\n${held}`;
  if (step.kind === "append") return `${held}\n\n${step.text}`;
  const all = lines(held);
  const last = all.findLastIndex((line) => checklistLine.test(line));
  if (last === -1) return `${held}\n\n- [ ] ${step.item}`;
  all.splice(last + 1, 0, `- [ ] ${step.item}`);
  return all.join("\n");
}

const placement =
  "Notes takes new text only at the start or end of a note, or as a new checklist item after its last one, and";

/**
 * The writes that turn `held`, the body Notes holds, into `wanted`, the body
 * edited in Marfa, in the order they are sent: text before, checklist items,
 * text after. Declined for any edit Notes can't take that way, or wouldn't
 * store as it was written.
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
  if (placed === undefined)
    return { declined: `${placement} ${why(heldUnits, wantedUnits)}` };
  const wantedLines = lines(wanted);
  const steps: Step[] = [];
  const before = textOf(wantedLines, placed.before);
  if (before !== "") steps.push({ kind: "prepend", text: before });
  for (const one of placed.items)
    steps.push({ kind: "checklist", item: openItem.exec(one.key)?.[1] ?? "" });
  const after = textOf(wantedLines, placed.after);
  if (after !== "") steps.push({ kind: "append", text: after });
  for (const step of steps) {
    const problem =
      step.kind === "checklist"
        ? itemProblem(step.item)
        : addedProblem(step.text);
    if (problem !== undefined) return { declined: problem };
  }
  return { steps };
}

/**
 * The body a new note is made with: no blank lines at either end, and no line
 * of tags the note is given as tags, which Notes writes into the text itself.
 * Undefined where a line of tags only holds another, which Notes would keep as
 * plain text.
 */
export function createdText(
  body: string,
  tags: readonly string[],
): string | undefined {
  const given = new Set(tags.map((tag) => tag.toLowerCase()));
  const kept: string[] = [];
  for (const line of lines(body)) {
    if (!tagsOnly.test(line)) {
      kept.push(line.trimEnd());
      continue;
    }
    const named = line.match(/#[\p{L}\p{N}_-]+/gu) ?? [];
    if (named.some((tag) => !given.has(tag.slice(1).toLowerCase())))
      return undefined;
  }
  return kept.join("\n").replace(/^\n+|\n+$/gu, "");
}
