**Use for:** a file attached to a note in Apple Notes on the owner's Mac: an image, a scan, a drawing, a recording or any other file. It is read only. A drawing comes in as its image and a scanned document as its PDF.

**Fields:** `title` is the file's name and `note_id` is the note it belongs to. The bytes are uploaded once, and again only when the file changes in Notes.

**Edges:** `attached-to` runs to its note, and the file goes to the bin with its note.

**Gone:** a file removed from its note in Notes is archived. When Notes can't read a note's attachments, its files are kept as they are.
