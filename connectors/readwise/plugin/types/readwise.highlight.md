**Use for:** a Readwise highlight with its complete passage and annotation. Edits to `note`, `color`, `text` and tags go back to Readwise, and one put in the bin by itself is deleted there. For a highlight from Reader, an edit to `text` stays in Marfa. When an app deletes its highlights and sends them again, each one recognized stays the same row with your edits, unless the owner chose the source's copy.

**Making one:** set `text` and connect it to its source by `excerpt-of`; without a source it is not sent. Leave `account` out: the connector fills it in.

**Text:** the whole passage as Markdown, pictures included, as the export holds it, or Reader's where the export has none or Readwise cut it. `readwise_text` and `reader_passage` hold the export's and Reader's passage where they differ from `text`. Marfa names a highlight after its source, never after its passage. `note` is the separate annotation.

**Edges:** `excerpt-of` runs to its source, a passage taken from it, not a mention.
