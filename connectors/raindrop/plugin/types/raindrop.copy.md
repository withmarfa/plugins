**Use for:** the permanent copy Raindrop.io keeps of a saved page, as a file. The connector imports ready copies from a Pro account up to `raindrop_file_max_bytes`.

**Fields:** `raindrop_id` is the bookmark's id, `copied_at` when Raindrop made the copy, `raindrop_size` its size in bytes as Raindrop gives it, and `blob_ref` and `mime_type` the file Marfa holds.

**Edges:** `attached-to` runs to its bookmark, and the copy goes with it.
