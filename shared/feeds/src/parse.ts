import { parseFeed, parseJsonFeed } from "feedsmith";

export const maxFeedEntries = 5000;

// Parsing holds an object per element, so their count, more than the bytes, sets the memory a feed takes; the largest real feeds hold about 200,000.
export const maxFeedElements = 300_000;

// Parsing holds an object per attribute too, and a feed of few elements can carry millions of them; the largest real feeds hold well under a third of this.
export const maxFeedAttributes = 1_000_000;

export class TooManyEntries extends Error {
  override name = "TooManyEntries";
}

export class TooManyElements extends Error {
  override name = "TooManyElements";
}

export class TooManyAttributes extends Error {
  override name = "TooManyAttributes";
}

// A cheap refusal before the parse. The count only has to be no lower than what the parser builds, so a name with no value, one with no quotes and values with no space between them each count.
function countTags(text: string, limits: Required<ParseLimits>): void {
  const { maxEntries, maxElements, maxAttributes } = limits;
  const name = /[^\s/>]*/y;
  const tagEnd = /["'>]/g;
  const attribute = /\s+(?=[^\s/>])/g;
  let elements = 0;
  let entries = 0;
  let attributes = 0;
  let spaced = 0;
  let quoted = 0;
  const over = (): void => {
    if (attributes + Math.max(spaced, quoted) > maxAttributes) {
      throw new TooManyAttributes();
    }
  };
  const counted = (from: number, to: number): void => {
    if (to <= from) return;
    const tag = text.slice(from, to);
    attribute.lastIndex = 0;
    while (attribute.exec(tag) !== null) {
      spaced += 1;
      over();
    }
  };
  for (let at = text.indexOf("<"); at !== -1; at = text.indexOf("<", at)) {
    const skipTo = text.startsWith("<!--", at)
      ? "-->"
      : text.startsWith("<![", at)
        ? "]]>"
        : undefined;
    if (skipTo !== undefined) {
      const end = text.indexOf(skipTo, at + 3);
      if (end === -1) return;
      at = end + skipTo.length;
      continue;
    }
    const next = text[at + 1];
    if (next === "?" || next === "/" || text.startsWith("<!D", at)) {
      at += 1;
      continue;
    }
    elements += 1;
    if (elements > maxElements) throw new TooManyElements();
    name.lastIndex = next === "!" ? at + 2 : at + 1;
    const found = name.exec(text)?.[0] ?? "";
    const local = found.toLowerCase().split(":").pop();
    if (local === "item" || local === "entry") {
      entries += 1;
      if (entries > maxEntries) throw new TooManyEntries();
    }
    tagEnd.lastIndex = name.lastIndex;
    spaced = 0;
    quoted = 0;
    let from = name.lastIndex;
    for (;;) {
      const mark = tagEnd.exec(text);
      if (mark === null) return;
      counted(from, mark.index);
      if (mark[0] === ">") {
        attributes += Math.max(spaced, quoted);
        at = mark.index + 1;
        break;
      }
      const close = text.indexOf(mark[0], mark.index + 1);
      if (close === -1) return;
      quoted += 1;
      over();
      tagEnd.lastIndex = close + 1;
      from = close + 1;
    }
  }
}

export interface ParseLimits {
  maxEntries?: number;
  maxElements?: number;
  maxAttributes?: number;
}

// A JSON Feed holds its markup in strings, not elements, and its entries
// are counted once it is parsed. It is parsed as JSON alone: the parser's
// own detection looks for feed tags anywhere in the text, so a post about
// RSS in a JSON Feed would be taken for RSS, and an XML feed behind a
// leading brace would escape the tag counts.
export function parseFeedDocument(
  text: string,
  {
    maxEntries = maxFeedEntries,
    maxElements = maxFeedElements,
    maxAttributes = maxFeedAttributes,
  }: ParseLimits = {},
) {
  if (text.trimStart().startsWith("{")) {
    const feed = parseJsonFeed(text);
    if ((feed.items?.length ?? 0) > maxEntries) throw new TooManyEntries();
    return { format: "json" as const, feed };
  }
  countTags(text, { maxEntries, maxElements, maxAttributes });
  return parseFeed(text);
}
