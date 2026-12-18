**Use for:** a playlist of the person's own on YouTube, or their Liked videos, as the YouTube connector reads it. Read only. Something meant to stay in Marfa only is a `core.collection`.

**Playlist type:** `liked` for Liked videos, whose ID is `LL`, else `own`. Videos in Liked videos are ordered by when they were liked, newest first. Watch history and Watch Later are not read, since YouTube answers both empty.

**Lifecycle:** a playlist YouTube confirms is deleted is archived, and its videos leave it. One YouTube cannot list for a run is left as it was.

**Edges:** its videos are `in-collection` to it, in YouTube's order.
