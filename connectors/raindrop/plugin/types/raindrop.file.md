**Use for:** a file uploaded to Raindrop.io, such as a PDF or a picture saved as a bookmark of its own. The connector imports uploads up to `raindrop_file_max_bytes`.

**Fields:** `raindrop_id` is the bookmark's id, `file_name` the name it was uploaded under, `raindrop_size` its size in bytes as Raindrop gives it, and `blob_ref` and `mime_type` the file Marfa holds.

**Edges:** `attached-to` runs to its bookmark, and the file goes with it.
