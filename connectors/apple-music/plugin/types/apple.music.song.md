**Use for:** a song or music video in the Music app's library on the owner's Mac. A song can't be made or deleted from Marfa: songs come from the Music library. Something meant to stay in Marfa only is a `core.media.song`.

**Fields:** the song's love is the `favorite` tag, `disliked` is Music's Suggest Less, and `rating` is the star rating, 1 to 5. Those three go back to Music; any other field is put back. Music keeps only one of love and dislike. A song with `in_library` false is only in a playlist, and is read only.

**Edges:** `in-collection` runs to its album, at disc × 1000 + track number, and to each playlist that holds it, at its first place there, from 1. Connecting a song to a playlist adds it in Music, and the songs Marfa holds there take Marfa's order by `position`; a song Music holds that Marfa doesn't keeps its place. Removing the connection removes every copy from the playlist.
