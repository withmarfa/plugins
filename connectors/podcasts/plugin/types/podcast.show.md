**Use for:** a podcast someone follows, as the Podcasts connector reads it from the show's RSS feed: a series with the feed's origin and an identity hash beside the series' fields.

**Body:** the show's notes as Markdown. **Description:** the notes as plain text. **Status:** `ended` when the feed says the show is complete, else `ongoing`. **Medium:** `video` for a video show, else `podcast`.

**Lifecycle:** removing the show from the connector's settings archives it and leaves its episodes; adding it back brings it back.

**Edges:** its episodes are `in-collection` to it.
