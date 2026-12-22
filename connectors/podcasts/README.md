# Podcasts

Reads the podcasts you follow into Marfa: one item for each show and one for each episode, every episode `in-collection` of its show. It reads each show's RSS feed and only reads: nothing goes back to a feed. It gives each show and episode a small thumbnail of its artwork, keeps an episode's chapters and transcript, and, when you turn it on, the audio of episodes you keep in your library.

## What it brings

| Kind         | Type                 | Carries changes back | Ships |
| ------------ | -------------------- | -------------------- | ----- |
| `show`       | `podcast.show`       | No                   | On    |
| `episode`    | `podcast.episode`    | No                   | On    |
| `transcript` | `podcast.transcript` | No                   | On    |
| `audio`      | `podcast.audio`      | No                   | Off   |

## Add it

1. Install the plugin: `marfa plugins install podcasts`.
2. Assign it to a connector host: `marfa plugins assign podcasts --host <host>`. The host mints the connector's key.
3. Store the podcasts to follow with `marfa plugins secret podcasts podcasts_feeds`. It reads the value from standard input, because a private feed's address holds a token. Give one feed address or Apple Podcasts link per line, or paste an OPML export from your podcast app.
4. Optionally bring each show's back catalogue: `marfa plugins settings podcasts --set podcasts_back_catalogue=true`.
5. Optionally map the kinds to your own types and tiers: `marfa plugins mapping show podcasts`, then `marfa plugins mapping set podcasts <file>`.

## Settings

| Setting                     | What it holds                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `podcasts_feeds`            | The podcasts to follow: feed addresses (`feed:`, `itpc:` and `pcast:` addresses too) or Apple Podcasts links, one per line, or an OPML export.         |
| `podcasts_back_catalogue`   | Whether to bring each show's older episodes as well as its newest ones. Off by default.                                                                |
| `podcasts_private_hosts`    | Hosts on this machine or a private network that a feed, its artwork, its chapters, its transcripts or its audio may be read from, separated by spaces. |
| `podcasts_audio_max_mb`     | The largest audio file to save, in megabytes: 500 by default, from 1 to 4,096.                                                                         |
| `podcasts_confirm_archives` | The value a held batch of archives names, set for one run to let it through.                                                                           |

A line or outline that is neither a feed address nor an Apple Podcasts link stops the run, and the error names it by its number. Errors and conditions name a feed by its number and its origin, never its path, which may hold a token.

## Episodes

A show read for the first time brings its newest 10 episodes. After that, each run brings every episode newer than the oldest one written. An episode that appears in the feed with an older date is back catalogue, so it comes only with `podcasts_back_catalogue` on. The back catalogue is every episode the feed still lists: many feeds list only their recent episodes, and an episode a feed no longer lists cannot be brought. With it on, a run brings up to 500 older episodes of a show and 2,000 in all, and the next runs go on from where it stopped.

A run converts up to 32 Mi characters of a show's episodes. Episodes past that come in the next run, and so do episodes whose notes it ran out of time to convert.

A feed whose content has not changed since the last run is not read again, and a feed whose content changed while its show and episodes did not, such as one that sets its build date to the time of each request, writes nothing. When episodes already written change, the connector writes again only the episodes that share a group of about 32 with a changed one, up to 500 of a show and 2,000 in all a run, and the next runs go on with the groups left. A new episode writes no other episode again, and neither does turning `podcasts_back_catalogue` on or off. When an update of the connector or its plugin, or a change to your mapping, changes what the connector writes, it writes every episode again once, in the same shares. A feed whose episodes change on every read writes up to 500 of them again on every run. An episode that leaves its feed is never archived, and the episodes in its group are written again once. When a show's host gives its episodes new identifiers, an episode with the same title and a date within a day keeps its item, once at least three episodes agree, or every episode of a feed that lists fewer. Once they agree, the episodes still to come from that feed, in later runs or from its back catalogue, keep their items the same way, one at a time.

An episode's `media_url` is the address the feed gives, so the episode of a private feed may hold the feed's token in it. It stays on the episode after you unfollow the show.

## Following and unfollowing

Removing a podcast from `podcasts_feeds` archives its show and leaves its episodes as they are. No show is archived in a run where a podcast newly added to `podcasts_feeds` could not be reached, could not be looked up through Apple Podcasts, or answered 408, 429 or a 5xx status, because it may be the same show at a new address, and a condition names that podcast and how many shows wait. A podcast that answers another status, is refused or is not a feed holds back no archive. When a run would archive every show, or more than 20 shows and a quarter of them, or more than 100, it archives none and raises a condition naming the value to set in `podcasts_confirm_archives` for one run. Adding the podcast back brings its show back.

A show keeps its item when you change its address in `podcasts_feeds`: the connector knows it again by an address it was read from, by its `podcast:guid`, or by at least three of the newest episodes it already holds, with the same identifiers and titles, or, when the show's title is unchanged, the same titles and dates within a day. A podcast listed twice is read once: the second entry takes the show the first has and raises a condition until you remove one of them.

## Moves and failures

- A feed that answers with a permanent redirect is read from its new address from then on. When the new address serves a different podcast, nothing is written from it, no move is kept, and a condition says so. When the new address later fails or serves something else, the feed's own address is read again, and a permanent redirect is not kept for a week. A feed whose address holds a user name or password is never moved, so it follows the redirect on each run.
- A feed that names a new address with `itunes:new-feed-url` is read from it only when that address serves the same show. An address that leads back to the same feed is no move.
- A feed that answers `410 Gone` is tried again once a day, with a condition, until you remove it.
- A feed that fails raises a condition and keeps what it wrote. The run fails only when no podcast could be read.

## Apple Podcasts links

An Apple Podcasts link is turned into its show's feed through Apple's public lookup at `itunes.apple.com`, which receives the show's Apple ID and nothing else. The answer is kept for 30 days, so a run asks Apple only for new links and ones due again, at most 20 times. When Apple does not answer, the last feed it gave is read.

## Thumbnails and chapters

A show's and an episode's `thumbnail` is made from its `image_url` as the RSS connector makes one: made again only when the image's address changes, and remembered when it is refused. An episode with its show's artwork shares the show's thumbnail. `chapters` comes from the chapters file an episode names (`podcast:chapters`). A run makes at most 50 thumbnails and reads at most 50 chapters files, so a new show fills in over a few runs.

## Transcripts

Each episode's feed may name several transcripts. The connector picks one, WebVTT first, then SRT, then JSON, and never an HTML or plain text one. It decides the format from the bytes, not from what the feed or host says: WebVTT, SRT and JSON transcripts are saved as WebVTT, and HTML and plain text are skipped, since hosts that list only plain text serve untimed prose. It saves it as WebVTT (`text/vtt`, timestamps as `HH:MM:SS.mmm`, speaker names as `<v Name>` voice spans) in a `podcast.transcript` item `attached-to` its episode, with a `derived-from` edge to its episode, and to its audio too once the audio is saved. The audio is saved before the transcripts in a run, so a transcript and its audio saved in the same run are connected at once. Marfa reads the file's text, so search finds it. A transcript over 10 MiB is skipped.

It fetches at most 50 transcripts a run, and only when the episode has none or the feed names a different address. A transcript that could not be fetched is asked for again as audio is (below). A transcript you put in the bin or delete is not made again for that episode, even if the feed's address changes. Putting an episode in the bin bins its transcript, and restoring the episode restores it. Deleting the episode from the bin deletes the transcript too, and so does the bin deleting them once their time in it runs out (60 days by default). Putting the audio in the bin or deleting it leaves the transcript.

A transcript saved before transcripts were attached to their episodes is attached on the next run, if it's still derived from the episode its key names. An attachment you draw yourself is kept beside it. A transcript in the bin at that run is checked the same way on the first run after you restore it, and one whose episode is in the bin is attached once the episode is back. One whose episode was deleted is never attached. While the transcript kind or the episode kind is off, nothing is attached and the check waits.

## Audio

The `audio` kind ships off. Turn it on with `marfa plugins mapping`, and the connector saves the audio of each active episode that is in your library, as a `podcast.audio` item attached to the episode. An episode still in the feed is never downloaded.

- Mapping the `episode` kind to the library tier saves the audio of every episode written there from then on. Changing the mapping later moves no episode already written.
- Moving an episode back to the feed stops its audio from being saved and keeps any file already saved.
- While episodes in your library wait for their audio, a condition (`audio:waiting`) says how many, and says "at least" when some shows were not yet visited that run.
- A file is not saved when it is over `podcasts_audio_max_mb`, judged on the size the host reports and on the bytes received, never on the length the feed claims. A condition (`audio:too-large`) says how many episodes' audio is too large. It is tried again when the setting rises.
- A file far shorter than its episode, under 1,000 bytes for each second the feed gives as its duration, is not saved. It is tried again as a failed download is, and after a second refusal of the same file it waits as a missing file does, since the feed probably overstates the duration. A condition (`audio:too-short`) says how many episodes' audio is far shorter than the feed says.
- A run starts at most 3 files, 2 GiB or 30 minutes of downloads. A download that has begun is not cut by that budget, only when the host goes quiet for 60 seconds, the file passes the cap or the run is stopped.
- It follows up to 10 redirects, and only to public hosts. The one private host `podcasts_private_hosts` lists for the feed is the exception.
- A failed download is tried again after 30 minutes, then after twice as long, up to a day. A file that is missing (404 or 410) is tried again after a week, then after twice as long, up to 8 weeks. A file that fails waits its turn and never holds back another show's files.
- When an episode's guid and its enclosure's address change together, its saved file moves with it and is not downloaded again, also when the change came while the audio kind was off.
- Putting the episode in the bin puts its audio in the bin. An audio item you put in the bin or delete is not saved again for that episode.

## How the connector goes through your shows

Thumbnails, chapters, transcripts and audio are made after the feeds are read. The connector looks first at the next show in turn, then at the shows it wrote to, then at the others in turn, one show's episodes at a time and at most 5,000 episodes a run, and goes on next run from the show where it ran out of its budget. It never reads every episode you hold at once for this, and it asks Marfa for the transcripts and audio it holds by key, 500 at a time. A person moves an episode to the library at any time, so while the audio kind is on the connector comes round every hour, and otherwise every day.

If you map shows onto a type that isn't a collection, Marfa doesn't keep which show an episode is in. The connector then makes these only for the 5,000 episodes newest in Marfa. When a show's feed moves or gives its episodes new identifiers, the connector reads every episode once to find the show's own.

## Limits

The connector reads a feed in one thread under the connector host's 512 MB heap. It refuses a feed over 64 MiB, on the wire and decompressed, or with more than 12,000 episodes, 600,000 elements or 2,000,000 attributes, before parsing it. The largest feed those limits admit reads in about 160 MB of the heap, and in about 220 MB when its episodes' notes reach the 32 Mi characters a run converts.

It asks every feed with the `User-Agent` `MarfaPodcasts (+https://github.com/withmarfa/plugins)`.

## Read more

- Marfa's docs: [Give a connector its settings and secrets](https://docs.marfa.so/use/connector-settings).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
