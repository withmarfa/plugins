# Apple Music

Keeps the library in the Music app on a Mac in step with Marfa. Songs, albums, playlists and playlist folders come in. Playlists, and a song's love, dislike and star rating, go back. The connector reads and writes Music through the Apple bridge, the program on the Mac that reads Music's library and controls the Music app, and never touches Music's files itself. It needs no Apple Developer account and doesn't use the Apple Music API: only the Music app, signed in to your Apple Account.

## What it brings

| Kind       | Type                   | What it is                                                                                |
| ---------- | ---------------------- | ----------------------------------------------------------------------------------------- |
| `song`     | `apple.music.song`     | A song or music video in the library, or in one of your playlists. A `core.media.song`.   |
| `album`    | `apple.music.album`    | An album of the library's songs, with its artwork as the thumbnail. A `core.media.album`. |
| `playlist` | `apple.music.playlist` | A playlist: one you made, a Smart Playlist or an Apple Music playlist. A collection.      |
| `folder`   | `apple.music.folder`   | A playlist folder. A collection its playlists and folders join.                           |

Every kind lands in the feed, and none expires from it, so the first run brings the whole library into the feed at once.

Between scheduled runs the connector asks the bridge for a cheap revision of the library, and starts a run only when the revision has moved. A run reads the whole library in one snapshot, in pages, and writes only what changed. A run that the bridge can't answer whole fails and archives nothing: the bridge unavailable or not running, Music signed out, still loading its library or not answering, the bridge not allowed to control Music, or a program on its port that isn't the bridge. So does a library that holds far fewer songs than the bridge last read, as when Music is signed out of iCloud Music Library; if you removed those songs on purpose, run `apple-bridge accept music` on the Mac. While the bridge finishes a playlist change it started, such as one a restart cut short, a run waits and reads again.

| In Music                                      | In Marfa                                                                                                                                        |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A song's name, artist and album               | `title`, `author` and `album`, with `album_artist` and `composer`. A song with no name reads as "Untitled song".                                |
| Genre, length, track and disc                 | `genre`, `duration` in seconds, `track_number` and `disc_number`.                                                                               |
| Year and release date                         | `year`, and `published_at`: the release date, or 1 January of the year.                                                                         |
| Date added                                    | `added_at`, and the item's `occurred_at`.                                                                                                       |
| Plays and skips                               | `play_count`, `last_played_at`, `skip_count` and `last_skipped_at`.                                                                             |
| How the library holds the song                | `cloud_status`: `purchased`, `matched`, `uploaded` or `subscription` (from Apple Music), among others. `media_kind` is `song` or `music_video`. |
| Favorite (love)                               | Marfa's `favorite` tag.                                                                                                                         |
| Suggest Less (dislike)                        | `disliked`.                                                                                                                                     |
| Star rating                                   | `rating`, 1 to 5, and none for no rating.                                                                                                       |
| A song only in a playlist, not in the library | `in_library` false, and the song marked read only.                                                                                              |
| The song's album                              | An `in-collection` connection to the album's row, at `position` disc × 1000 + track number, so disc 2 follows disc 1.                           |
| The song's place in a playlist                | An `in-collection` connection to the playlist's row, at `position` its place, from 1.                                                           |
| An album                                      | `title`, `author`, `year`, `published_at`, `num_tracks`, `disc_count` and `compilation`, and its artwork as the `thumbnail`.                    |
| A playlist                                    | `title`, `description`, `playlist_kind` (`playlist`, `smart` or `apple_music`), `published` and `song_count`.                                   |
| A folder                                      | `title`.                                                                                                                                        |
| A playlist's or folder's folder               | A `child-of` connection to the folder's row.                                                                                                    |
| Each thing's identifier                       | `song_id`, `album_id`, `playlist_id` and `folder_id`: Music's persistent ID, 16 hexadecimal characters.                                         |

- **A song held twice in a playlist** has one connection to it, at its first place. Marfa holds one `in-collection` connection for each song and playlist.
- **Songs Marfa can't connect.** The bridge reads only the songs in your library or in a playlist you made, so an Apple Music playlist connects only to those. `song_count` counts every song Music holds in the playlist, so it can be more than the songs connected to it.
- **Thumbnails.** A run makes the thumbnails of at most 50 albums, so a large library's artwork fills in over several runs. An album's thumbnail is made again whenever its artwork changes, and not otherwise. Artwork the bridge can't load at the moment is tried again after half an hour, or at once when it changes.
- **Playlists Music makes for itself,** such as Purchased and Music Videos, aren't read, and neither are podcasts, audiobooks or other items that aren't songs or music videos.

## What goes back

A change you make in Marfa reaches Music at the next run, which starts within seconds of the change. The bridge reads each write back from Music before it answers, so a change Music didn't keep is put back in Marfa, with a condition.

| In Marfa                                      | In Music                                                                                                                                                                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A playlist made                               | Made once, with its description, in its folder. The songs connected to it are then added in one change, in Marfa's order.                                                                                                 |
| A playlist renamed, or its description edited | Sent. A value equal to what Music holds isn't sent.                                                                                                                                                                       |
| A playlist moved into a folder                | Moved. A folder Music no longer holds is declined. A move out of a folder to the top of the library is declined and put back, since Music can't make it; move it in Music.                                                |
| A song connected to a playlist                | Added, and put in Marfa's order: see below. A song that isn't in your library is declined, since Music adds only songs in the library. In a playlist that holds a song twice, it's added at the end, with a condition.    |
| A song's connection to a playlist removed     | Removed from the playlist, every copy of it.                                                                                                                                                                              |
| A song's connection moved                     | Put in Marfa's order: see below. In a playlist that holds a song twice, a move is declined, since Music could take away a copy.                                                                                           |
| A playlist trashed                            | Deleted at the next run; a large batch waits until you confirm it: see [Holds](#holds). The bridge keeps a copy for 30 days.                                                                                              |
| A playlist restored                           | Brought back from the bridge's copy, with its songs in order, less any that isn't in your library or that Music didn't add, which a condition counts. Where the bridge kept no copy, made again, empty, with a condition. |
| A song's `favorite` tag added or removed      | Loved, or the love taken off.                                                                                                                                                                                             |
| `disliked` set or cleared                     | Marked Suggest Less, or the mark taken off. Music keeps only one of love and dislike, so setting one clears the other. When you set both before a run, the love stands.                                                   |
| `rating` set or cleared                       | The star rating set, or cleared.                                                                                                                                                                                          |

- **A playlist's order.** For each playlist a run changes, the connector reads the playlist's songs and their positions in Marfa once. It places only the songs you added or moved in Marfa: each goes after the last song that comes before it in Marfa's order. Every other song keeps its place in Music, so an order you changed in Music stays, and so does a song Music holds that Marfa doesn't show, such as one you put in the bin.
- **Changes a run sends.** Every song a run adds to a playlist goes in one change, the first the run sends to that playlist. On a run that a change in Marfa started, that is every song added with a change waiting in Marfa. Each song you move or remove is a change of its own, and a move that leaves the order as Music holds it sends nothing.
- **What isn't a song from Music.** Something in a playlist in Marfa that isn't a song from Music, such as an album, isn't sent, and the condition `apple-music-not-carried:<playlist>` names it.
- **What Marfa declines.** A song made in Marfa is declined: songs come from the Music library, and the connector can't add one. A song trashed in Marfa is never deleted from the library; it stays in Marfa's bin with a condition. A change to any other field of a song, and any change to an album or a folder, is put back at the next run. Something meant to stay in Marfa belongs in a `core.media.song` or a `core.collection` instead.
- **Read only.** Marfa never changes a Smart Playlist, an Apple Music playlist, a playlist you published to Apple Music (shared by link, on your profile or collaborative), a playlist the bridge can't classify, a folder, or a song that is only in a playlist and not in the library. A change to one is declined and put back, with a condition giving the reason. A trash isn't put back: the row stays in Marfa's bin and Music keeps the playlist.
- **A change that half lands.** Where Music takes part of a change to a song and refuses the rest, such as a rating and a place in a published playlist, the part it took stays, and only the refused part is put back, with a condition naming it.
- **A conflict.** When Music changes a playlist or a song after the run read it, the bridge writes nothing. For a playlist, the run reads Music again and works out the change from what it now holds, once; for a song, or a playlist that changes again meanwhile, the next run reads it again and sends what still differs.
- **A write whose answer is lost.** The bridge makes a playlist once for each request, so a create whose answer was lost is asked again with the same request at the next run and linked to what it made, never made twice. Where Music holds that playlist otherwise than Marfa asked, as when it changed in Music meanwhile, the condition `apple-music-not-kept:<row>` says so, and Marfa and Music each keep what they hold until it changes again.
- **A new playlist that Music's library doesn't list yet.** The library can list a playlist only some time after Music makes it. Until it does, for up to an hour, the row stays, and changes to the playlist and to the songs you put in it wait, with a condition. A playlist still not listed after an hour is taken as deleted in Music.
- **Music not answering.** A write the bridge can't make now, because Music is closed, busy or signed out, is sent again at the next run. Nothing is put back.

## Holds

- **Deleting playlists.** A playlist trashed in Marfa is deleted in Music at the next run, and the bridge keeps a copy for 30 days, which restoring the row brings back. A run that would delete more than 20 playlists and more than a quarter of the library's, or more than 100, deletes none of them and raises the condition `deletes-held`, which starts with the value to set: `marfa plugins settings apple-music --set apple_music_confirm_deletes=<value>`. The value confirms exactly that batch, once. The condition names how many songs of each playlist aren't in your library, which a restore can't bring back. Restoring the playlists in Marfa instead deletes none of them.
- **Removing many songs from a playlist.** A run that would remove more than 20 songs and more than a quarter of a playlist, or more than 100 songs, removes none of them and raises a condition with the value to set for `apple_music_confirm_removals`, for one run. Only the songs you took out in Marfa count. Songs that Music gained and Marfa doesn't show yet don't count. The value confirms exactly those songs of that playlist, once. Put songs back in Marfa and what is left still waits, however few, for the value the condition then gives. The hold ends once you put every song back. Songs held in two playlists go from each once its own value is given, and a song you put back in one goes back to it while the other still waits.
- **Large batches of archives.** A run that would archive every song, album, playlist or folder, more than 20 and more than a quarter of them, or more than 100 of them, holds the batch until you set `apple_music_confirm_archives` to the value its condition names.
- **Another Apple Account.** When Music is signed in to a different Apple Account than the one the connector read from, it reads nothing and stops with exit code `4` until you set `apple_music_confirm_accounts` to the value its message names.
- **Read only.** Turn on `apple_music_read_only` to send Music nothing. A change you make in Marfa meanwhile is put back from Music, and isn't sent when you turn it off.

## Known limits

- **Only the library.** There's no Apple Music catalog search, and a song that isn't in the library can't be added. Recently played, recommendations and each song's Apple Music link aren't read. Listening shows only as plays, skips and their last times.
- **No artist kind.** A song's artist is its `author`.
- **What Marfa doesn't show the connector.** Marfa shows the connector only its own rows, so a note or another connector's song in a playlist in Marfa is left out of the order sent to Music, with no condition.
- **A love that a dislike cleared** leaves Marfa at the next run. A dislike that a love cleared leaves at once.

## Add it

1. On the Mac, start the Apple bridge, and sign Music in to your Apple Account.
2. Choose Allow Control of Music in the bridge's menu, and allow it when macOS asks.
3. Install the plugin: `marfa plugins install apple-music`.
4. Assign it to the Mac's connector host: `marfa plugins assign apple-music --host <host>`.
5. Approve the plugin and store its key in one step: `apple-bridge approve apple-music | marfa plugins secret apple-music apple_bridge_key`.
6. Optionally, read everything first with writes off: `marfa plugins settings apple-music --set apple_music_read_only=true`.

## Settings

| Setting                        | Default | What it does                                                                    |
| ------------------------------ | ------- | ------------------------------------------------------------------------------- |
| `apple_bridge_key`             | None    | The plugin's key from `apple-bridge approve apple-music`. Required, and secret. |
| `apple_music_confirm_accounts` | None    | Confirms one change of Apple Account, for one run.                              |
| `apple_music_confirm_archives` | None    | Confirms one large batch of archives, for one run.                              |
| `apple_music_confirm_deletes`  | None    | Confirms one large batch of playlist deletes, for one run.                      |
| `apple_music_confirm_removals` | None    | Confirms removing many songs from one playlist, for one run.                    |
| `apple_music_read_only`        | Off     | Sends Music nothing.                                                            |

The bridge's port isn't a setting of the plugin. The connector uses the port that the bridge's own settings name, so set another with `apple-bridge port <n>` alone.

## Read more

- The bridge: [withmarfa/apple-bridge](https://github.com/withmarfa/apple-bridge).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
