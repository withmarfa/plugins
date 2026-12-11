**Use for:** a note in Apple Notes on the owner's Mac. It is read only: Marfa never changes a note in Notes. Writing of your own is a `core.note`.

**Fields:** `title` is the note's first line and `body` is the rest, as Markdown. An attachment shows in the body as a placeholder such as `[Image: IMG_0001.jpeg]`, and a link to another note is a Markdown link to its `applenotes:` address. A locked note comes in by `title` and its dates only, with `locked` true, and Marfa clears the text it held of it. Dates are `apple_notes_created_at` and `apple_notes_updated_at`. When Notes can't read a note's text, `body` keeps what Marfa last held and a condition says so.

**Tags:** the note's hashtags are Marfa tags, and a pinned note is the `favorite` tag.

**Edges:** `in-collection` runs to its one folder, and `references` to each note it links to. Its files are `attached-to` it.

**Gone:** a note deleted in Notes, or in Recently Deleted, is archived. It comes back active if Notes holds it again.
