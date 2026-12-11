**Use for:** a note in Apple Notes on the owner's Mac. Writing of your own is a `core.note`.

**Fields:** `title` is the first line and `body` the rest, as Markdown. An attachment shows as a placeholder such as `[Image: IMG_0001.jpeg]`. A locked note has `title` and dates only. `editable` false, with `uneditable_reason`, marks a locked, shared or non-iCloud note.

**Writing back:** Notes takes text added at the start or end of `body`, a new `- [ ] item` after the last checklist item, tags, the pin and a folder move. Text is sent once the row has been still 2 minutes. Any other edit, a title change included, is put back and kept as a conflicted copy.

**Tags:** hashtags are Marfa tags, and a pinned note is the `favorite` tag.

**Edges:** `in-collection` runs to its one folder, and `references` to each note it links to. Its files are `attached-to` it.

**Gone:** a note deleted in Notes is archived. The bin moves it to Recently Deleted, and a restore brings it back.
