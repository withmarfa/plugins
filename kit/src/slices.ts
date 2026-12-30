// MiniJinja (minijinja-js 3.1.0) takes a slice of `none` as an empty list,
// which writes as `[]`, and `undeclaredVariablesInStr` skips a whole slice
// expression. Its API reaches neither, so a template that slices is
// rewritten before the engine reads it.

interface Token {
  readonly text: string;
  readonly at: number;
}

interface Slice {
  // Where the expression being sliced starts.
  readonly start: number;
  readonly open: number;
  readonly colons: readonly number[];
  readonly close: number;
}

const token =
  /\s+|"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'|[\p{ID_Start}_]\p{ID_Continue}*|\d+|[^]/uy;
const tagStart = /\{[{%#]/g;
const rawStart = /\{%[-+]?\s*raw\s*[-+]?%\}/y;
const rawEnd = /\{%[-+]?\s*endraw\s*[-+]?%\}/g;
const keywords = new Set(
  "and or not in is if elif else for set with recursive call filter".split(" "),
);

function endsValue(tokens: readonly Token[], at: number): boolean {
  const text = tokens[at]?.text;
  if (text === undefined) return false;
  if (/^[\p{ID_Start}_]/u.test(text))
    return !keywords.has(text) || tokens[at - 1]?.text === ".";
  return /^["'\d)\]}]/.test(text);
}

// Walks back over `a.b`, `a[0]` and `a()` to where the expression starts.
function startOf(
  tokens: readonly Token[],
  openers: ReadonlyMap<number, number>,
  last: number,
): number {
  let at = last;
  for (;;) {
    const open = openers.get(at);
    if (open !== undefined) {
      if (tokens[at]?.text !== "}" && endsValue(tokens, open - 1)) {
        at = open - 1;
        continue;
      }
      at = open;
    }
    if (tokens[at - 1]?.text !== ".") return at;
    at -= 2;
  }
}

// Reads one `{{ }}` or `{% %}` tag from `from`, and answers where it ends.
function readTag(source: string, from: number, found: Slice[]): number {
  const tokens: Token[] = [];
  const openers = new Map<number, number>();
  const stack: { index: number; colons: number[] }[] = [];
  token.lastIndex = from;
  while (token.lastIndex < source.length) {
    const at = token.lastIndex;
    if (
      stack.length === 0 &&
      (source.startsWith("}}", at) || source.startsWith("%}", at))
    )
      return at + 2;
    const text = token.exec(source)?.[0] ?? "";
    if (text.trim() === "") continue;
    const index = tokens.push({ text, at }) - 1;
    if (text === "(" || text === "[" || text === "{")
      stack.push({ index, colons: [] });
    else if (text === ":") stack.at(-1)?.colons.push(at);
    else if (text === ")" || text === "]" || text === "}") {
      const opened = stack.pop();
      if (opened === undefined) continue;
      openers.set(index, opened.index);
      if (
        text !== "]" ||
        opened.colons.length === 0 ||
        !endsValue(tokens, opened.index - 1)
      )
        continue;
      const start = startOf(tokens, openers, opened.index - 1);
      // A filter's or a test's arguments cannot be sliced: the engine
      // refuses the template, and says so of the owner's own text.
      const before = tokens[start - 1]?.text;
      if (before === "|" || before === "is") continue;
      found.push({
        start: tokens[start]?.at ?? 0,
        open: tokens[opened.index]?.at ?? 0,
        colons: opened.colons,
        close: at,
      });
    }
  }
  return source.length;
}

function slicesOf(source: string): Slice[] {
  const found: Slice[] = [];
  let from = 0;
  for (;;) {
    tagStart.lastIndex = from;
    const tag = tagStart.exec(source);
    if (tag === null) return found;
    rawStart.lastIndex = tag.index;
    if (tag[0] === "{#") {
      const end = source.indexOf("#}", tag.index + 2);
      from = end === -1 ? source.length : end + 2;
    } else if (rawStart.test(source)) {
      rawEnd.lastIndex = rawStart.lastIndex;
      from = rawEnd.test(source) ? rawEnd.lastIndex : source.length;
    } else from = readTag(source, tag.index + 2, found);
  }
}

type Edit = readonly [at: number, removed: number, added: string];

function edited(source: string, edits: Edit[]): string {
  let text = "";
  let from = 0;
  for (const [at, removed, added] of edits.sort((a, b) => a[0] - b[0])) {
    text += source.slice(from, at) + added;
    from = at + removed;
  }
  return text + source.slice(from);
}

// The template with `none` sliced as empty text. Every other value reaches
// the slice as the engine holds it: a filter written in JavaScript would turn
// `1.0` into `1`.
export function sliceNoneAsEmpty(source: string): string {
  return edited(
    source,
    slicesOf(source).flatMap(({ start, open }): Edit[] => [
      [start, 0, "(["],
      [open, 0, ", '']|reject('none')|first)"],
    ]),
  );
}

// The template with each slice written as a list, so that the engine walks
// the names in it. Only for reading names: it renders something else.
export function slicesAsLists(source: string): string {
  return edited(
    source,
    slicesOf(source).flatMap(({ start, open, colons, close }): Edit[] => {
      const bounds = [open, ...colons, close];
      const empty = (at: number): string =>
        source.slice(at + 1, bounds[bounds.indexOf(at) + 1]).trim() === ""
          ? "0"
          : "";
      return [
        [start, 0, "(["],
        [open, 1, `,(${empty(open)}`],
        ...colons.map((at): Edit => [at, 1, `),(${empty(at)}`]),
        [close, 1, ")])"],
      ];
    }),
  );
}
