**Use for:** a bookmark saved in Raindrop.io, one row per bookmark, from every collection, Unsorted and Trash. The connector carries bookmark edits back to Raindrop unless `raindrop_read_only` is on.

**Fields:** `url` is the saved link; one no URL parser reads is kept in `original_values.url` instead. `description` is Raindrop's excerpt and `notes` its note. `raindrop_type` is Raindrop's own word (`link`, `article`, `image`, `video`, `document`, `audio`). `saved_by` names another member of a shared collection who saved it. `broken`, `domain`, `copy_status` and `thumbnail` are Raindrop's.

**Trash:** a bookmark in Raindrop's Trash is archived with `in_trash` true, and comes back when it leaves Trash. One deleted for good is archived; the daily read of every bookmark finds it.

**Edges:** `in-collection` runs to its collection; a bookmark in Unsorted has none. Its highlights point to it through `excerpt-of`.
