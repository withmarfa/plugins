**Use for:** a passage highlighted in a Raindrop.io bookmark, with its note.

**Fields:** `text` is the passage as Raindrop holds it, and `note` the annotation. `color` holds Raindrop's color when Marfa's highlight colors include it; `raindrop_color` always holds Raindrop's own, one of twelve. `raindrop_bookmark` is Raindrop's id for the bookmark it is on. A highlight Raindrop holds without text is not written, and the run says how many.

**Lifecycle:** a highlight removed from its bookmark is archived, and so are the highlights of a bookmark deleted for good. The highlights of a bookmark in Raindrop's Trash stay as they are. A bookmark put in Marfa's bin takes its highlights with it, and Raindrop keeps them.

**Edges:** `excerpt-of` runs to its bookmark, a passage taken from it, not a mention.
