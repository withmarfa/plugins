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
