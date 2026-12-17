/** Readwise cuts a highlight's text at this many characters. */
export const readwisePassageLimit = 8_191;

// The export passage keeps pictures and formatting that Reader's plain passage drops, unless Readwise cut it at its limit.
export function highlightPassage(text: string, exportText: unknown): string {
  return typeof exportText === "string" &&
    exportText.trim() !== "" &&
    (exportText.length < readwisePassageLimit || text.trim() === "")
    ? exportText
    : text;
}

/** A passage without its Markdown, the closest to what Reader holds for it. */
export function plainPassage(markdown: string): string {
  return markdown
    .replace(/!\[[^[\]]*\]\((?:[^()]|\([^()]*\))*\)/g, "")
    .replace(/\[([^[\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, "")
    .replace(/(\*\*|__|~~|`)(.+?)\1/g, "$2")
    .replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, "$1")
    .replace(/(?<![\w_])_([^_\n]+)_(?![\w_])/g, "$1")
    .trim();
}
