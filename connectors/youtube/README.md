# YouTube

Reads the videos you like, your own playlists and the channels you subscribe to on one YouTube account into Marfa. It only reads: it never likes, subscribes, adds or deletes anything at YouTube. It signs in to Google through Marfa, with a Web application client you create in your own Google Cloud project. It uses one API, the YouTube Data API v3, and asks for one permission beyond your account's identity: `https://www.googleapis.com/auth/youtube.readonly`.

## What it brings

| Kind       | Type               | What it is                                                         |
| ---------- | ------------------ | ------------------------------------------------------------------ |
| `video`    | `youtube.video`    | A video you like or keep in one of your playlists.                 |
| `playlist` | `youtube.playlist` | A collection: your Liked videos, or a playlist you made.           |
| `channel`  | `youtube.channel`  | A channel you subscribe to, as a series that its videos belong to. |

| At YouTube                      | In Marfa                                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Title, description              | `title` and `body`.                                                                                                                   |
| Channel                         | `author`, the channel's name, and `channel_id`.                                                                                       |
| Published date                  | `published_at`.                                                                                                                       |
| Length                          | `duration`, in seconds.                                                                                                               |
| Language                        | `language`, where YouTube names the audio's language.                                                                                 |
| Picture                         | `image_url`, with a `thumbnail` the connector makes.                                                                                  |
| Who can watch                   | `privacy`: `public`, `unlisted` or `private`.                                                                                         |
| The watch page                  | `url`.                                                                                                                                |
| When you liked it               | `liked_at`.                                                                                                                           |
| A playlist a video is in        | An `in-collection` connection to the playlist's row, with `position`. Liked videos is a playlist too, and puts the newest like first. |
| A channel you subscribe to      | An `in-collection` connection from each of its videos that you hold, and `subscribed_at` and `handle` on the channel.                 |
| A video YouTube no longer shows | `unavailable` is `true`. The row keeps its title, description, picture and places.                                                    |

A video is in Marfa while you like it or it is in one of your playlists. A video you stop liking, and that is in no playlist, is archived once YouTube confirms the like is gone. A playlist you delete and a channel you unsubscribe from are archived. An archived row comes back when YouTube sends it again.

## What it can't bring

- **Watch history.** YouTube's API gives it to no app: the list it names for it answers empty.
- **Watch Later.** The same: Google answers empty.
- **Other people's transcripts.** Only someone who can edit a video may download its captions, so there are none for the videos you like. The connector reads none.
- **Video files.** Only the details of a video, never the video.
- **Subscriptions past the first 1,000, and likes past the newest 5,000.** See [Limits of the lists](#limits-of-the-lists).

## Quota

YouTube gives a Google Cloud project 10,000 units a day, spent by every request, and renews them at midnight Pacific time. A run reads everything and writes only what changed, so a run with nothing new costs the same as one with something new, plus a unit or two. Measured against the connector's stand-in for YouTube:

| Likes | First run | Each later run |
| ----- | --------- | -------------- |
| 500   | 24 units  | 14 units       |
| 5,000 | 204 units | 104 units      |

A run costs 4 units, plus one for every 50 likes, one for every 50 videos in each of your own playlists (at least one for each playlist) and one for every 50 subscriptions after the first 50, and one for every 50 videos that Marfa holds as unavailable and no list shows, which it asks about again each run. A first run costs about twice that, since it also asks for the details of each new video.

The plugin runs every 3 hours unless you choose another interval: 5,000 likes then cost about 830 units a day. Every 15 minutes would be 96 runs and about 10,000 units a day for 5,000 likes, the whole quota. Change it with `marfa plugins interval youtube <minutes>`, and go back to the plugin's own with `marfa plugins interval youtube --default`.

When the day's quota is spent the run fails, writes and archives nothing, and keeps the condition `youtube:quota`. The connector asks YouTube nothing more until the next midnight Pacific time, and then reads from the start. The condition clears at the first run that gets through.

## Conditions

| Condition            | When                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `google:sign-in`     | You haven't signed in yet.                                                                                                                                                                   |
| `google:reconnect`   | Google ended the connector's access, or the account is another one. See [When access ends](#when-access-ends).                                                                               |
| `youtube:quota`      | The day's quota is spent. See [Quota](#quota).                                                                                                                                               |
| `youtube:no-channel` | The Google account has no YouTube channel, so it has no likes, playlists or subscriptions to read. Nothing in Marfa changes.                                                                 |
| `youtube:window`     | YouTube counts more likes than it lists. Older likes already in Marfa stay, and none past the list are added. See [Limits of the lists](#limits-of-the-lists).                               |
| `archives-held`      | A run would archive more than 20 rows and a quarter of a kind, or more than 100, or every row of a kind. It waits until you set `youtube_confirm_archives` to the value the condition gives. |

## Limits of the lists

- **Likes.** YouTube lists only about the newest 5,000 likes. An older like already in Marfa stays, with its place in Liked videos and its `liked_at`, until YouTube confirms you no longer like it. One that was never in Marfa doesn't come in. A video that is in one of your playlists comes in with the playlist, and the connector asks YouTube whether you still like it.
- **Playlists or channels mapped onto a type that isn't a collection.** Marfa then keeps no video's place in a list. An older like stays by its `liked_at`, so keep that field where you also map videos. Without it, every held video that no list shows is asked about, and one that YouTube no longer shows stays.
- **Subscriptions.** YouTube's list reaches 1,000. A channel Marfa holds that the list leaves out is asked for by its ID, so it stays while you are subscribed. A channel you subscribed to beyond the first 1,000 isn't read in.
- **A playlist deleted while it is read.** It is skipped for that run: its rows and connections stay, and nothing it holds is archived. The run after finds it gone.
- **A deleted or private video.** YouTube then names only its title, so the row keeps what Marfa held, marked `unavailable`. While no list shows it, the connector asks YouTube about it each run, and clears `unavailable` once YouTube shows the video again.

## When access ends

The connector reads nothing and stops with exit code `4` until you sign in again with the account it started with. **Every item stays in Marfa**: nothing is archived because access ended. What changed at YouTube meanwhile arrives at the first run after you sign in.

## Add it

1. Install the plugin: `marfa plugins install youtube`.
2. Assign it to a connector host: `marfa plugins assign youtube --host <host>`. The host mints the connector's key.
3. In your Google Cloud project, turn on the YouTube Data API v3, configure the OAuth consent screen, and create an OAuth client of the type **Web application**.
   - While the consent screen is in Testing, add your Google account as a test user. Google ends the sign-in after 7 days for an External app, so publish the app for a lasting one.
   - Add `<sign-in address>/connect/oauth/callback` as an authorized redirect URI. Google accepts only an HTTPS address on a domain name, not an IP address. `localhost` is the one exception.
4. Store the client: `marfa plugins settings youtube --set google_client_id=<client ID>`, then `marfa plugins secret youtube google_client_secret`.
5. Sign in, open the address it prints in a browser, and choose the account: `marfa plugins sign-in youtube --wait`.

Until you sign in, the connector stops with the condition `google:sign-in`.

## Read more

- Marfa's docs: [Give a plugin's connector access to your Google account](https://docs.marfa.so/use/connector-google-access).
- Google's reference: [YouTube Data API](https://developers.google.com/youtube/v3/docs) and [its quota](https://developers.google.com/youtube/v3/determine_quota_cost).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
