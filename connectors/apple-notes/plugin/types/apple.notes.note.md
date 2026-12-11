**Use for:** a note in Apple Notes on the owner's Mac. Writing of your own is a `core.note`.

**Fields:** `title` is the first line and `body` the rest, as Markdown. An attachment is a placeholder such as `[Image: IMG_0001.jpeg]`. A locked note has `title` and dates only. Locked, shared, shared-folder and non-iCloud notes are read only.

**Writing back:** Notes takes text added at the start or end of `body`, a new `- [ ] item` after the last checklist item, tags, the pin and a folder move. Text is sent once the row is still for 2 minutes. Any other edit, a title change included, is put back and kept as a conflicted copy.

**Tags:** hashtags are Marfa tags, and a pinned note is the `favorite` tag.

**Edges:** `in-collection` runs to its one folder, and `references` to each note it links to. Its files are `attached-to` it.

**Gone:** a note deleted in Notes is archived, and one locked under a new identifier is purged. The bin moves a note to Recently Deleted; a restore brings it back.
