**Use for:** a playlist in the Music app on the owner's Mac. Making one in Marfa makes it in Music. Something meant to stay in Marfa only is a `core.collection`.

**Fields:** `title` and `description` go back to Music. `playlist_kind` is `playlist`, `smart` or `apple_music`. A Smart Playlist, an Apple Music playlist and one `published` to Apple Music are read only, with the reason: a change to one is put back.

**Edges:** its songs join it with `in-collection`, at their place, from 1; a song Music lists twice has one edge, at its first place. Renumbering positions reorders it in Music in one change. It joins its folder with `child-of`, and changing that moves it in Music. Music can't move a playlist out of a folder to the top of the library, so removing the edge is put back.

**Deleting:** moving a playlist to the bin deletes it in Music only once the owner sets `apple_music_confirm_deletes` to the value its `deletes-waiting` condition names. Restoring it brings it back.
