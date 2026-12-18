**Use for:** a playlist in the Music app on the owner's Mac. Making one in Marfa makes it in Music. Something meant to stay in Marfa only is a `core.collection`.

**Fields:** `title` and `description` go back to Music. `playlist_kind` is `playlist`, `smart` or `apple_music`. A Smart Playlist, an Apple Music playlist and one `published` are read only: a change to one is put back. `song_count` counts every song Music holds in it; an Apple Music playlist links only to songs in the library or the owner's playlists, so it can hold more.

**Edges:** songs join with `in-collection`, at their place, from 1; a song listed twice has one edge. Music places only the songs added or moved, each after the song before it in Marfa's order. It joins its folder with `child-of`; Music can't move a playlist out of a folder, so removing that edge is put back.

**Deleting:** moving it to the bin deletes it in Music at the next run; restoring it brings it back.
