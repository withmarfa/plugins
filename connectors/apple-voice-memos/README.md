# Apple Voice Memos

Brings Apple Voice Memos on a Mac into Marfa. The connector reads Voice Memos through the Apple bridge, the program on the Mac that holds Full Disk Access, and never touches Voice Memos' files itself. It is read only: recordings and folders come in, and nothing goes back. The connector doesn't change the audio, the titles or the folders in Voice Memos.

## What it brings

| Kind        | Type                          | What it is                                                                             |
| ----------- | ----------------------------- | -------------------------------------------------------------------------------------- |
| `recording` | `apple.voice_memos.recording` | A recording, from every folder and from none. A note, with its transcript as the body. |
| `folder`    | `apple.voice_memos.folder`    | A folder of recordings. A collection its recordings join.                              |

Between scheduled runs the connector asks the bridge for a cheap revision of the library, and starts a run only when the revision has moved. A run reads the whole library in one snapshot and writes only what changed. A run that the bridge can't answer whole fails and archives nothing: the bridge unavailable or not running, Full Disk Access missing, a program on its port that isn't the bridge, or Voice Memos' own store busy for longer than the run waits.

| In Voice Memos             | In Marfa                                                                         |
| -------------------------- | -------------------------------------------------------------------------------- |
| The recording's name       | `title`. A recording with no name reads as "Untitled recording".                 |
| Apple's transcript         | `body`. See [Transcripts](#transcripts).                                         |
| The date it was recorded   | `recorded_at`, and the item's `occurred_at`.                                     |
| Its length                 | `duration_seconds`.                                                              |
| Its folder                 | An `in-collection` connection to the folder's row, and `folder_id` and `folder`. |
| The audio file's change    | The item's `changed_at`, when the audio file is on the Mac.                      |
| The recording's identifier | `recording_id`, an uppercase UUID that is the same on every device.              |

Recently Deleted and Captured on Watch aren't folders, so they aren't read. Favorites is a view, not a folder: a favorite recording gets the `favorite` tag instead. The audio itself doesn't come into Marfa.

## Transcripts

Apple makes a transcript in Voice Memos. The bridge reads it from the audio file and gives one of four answers, which Marfa keeps in `transcript_state`, with the transcript's locale in `transcript_language`:

| `transcript_state` | What it means                                                             | The body                                                                             |
| ------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `present`          | The audio is on the Mac and holds a transcript.                           | The transcript. A recording with no speech has no body.                              |
| `none`             | The audio is on the Mac and holds no transcript.                          | No body.                                                                             |
| `unknown`          | The audio isn't on the Mac, is empty, or changed in the last few seconds. | The body Marfa already holds. A new row has none.                                    |
| `unreadable`       | The audio is settled, but the bridge couldn't decode its transcript.      | The body Marfa already holds. One condition, `transcript-unreadable`, says how many. |

A body is never blanked for a transcript that couldn't be read, under any mapping: a template that reads `body` leaves its field as it is until the transcript can be read. A recording that comes in without a transcript gets its body at the first run after Voice Memos makes one; nothing has to open the recording.

## What happens when something is missing

- **A recording or folder gone from Voice Memos** is archived, and comes back active when Voice Memos serves it again, with the body it held. Deleting a recording in Voice Memos moves it to Recently Deleted, which the bridge doesn't serve, so it is archived too.
- **A bridge that is unavailable is not an empty library.** The run fails and nothing is archived.
- **Large batches.** A run that would archive every recording or folder, more than 20 and more than a quarter of them, or more than 100 of them, holds the batch until you set `apple_voice_memos_confirm_archives` to the value its condition names. Deleting many recordings in Voice Memos at once meets this hold.
- **A busy Voice Memos store.** The bridge answers that it is busy while the database is locked. The run waits 10 seconds and reads again, up to three reads in all, then fails.

## Known limits

- **Read only.** A change you make to a recording or folder in Marfa is put back at the next run, and a condition, `put-back`, names the field. Keep what you write about a recording in another item that links to it.
- **Favorites come in, and tags don't.** A favorite recording carries Marfa's `favorite` tag, and unfavoriting it in Voice Memos removes the tag. Marfa never changes Voice Memos, so a `favorite` tag you add to a recording stays, and one you remove comes back while Voice Memos still holds the favorite. Voice Memos has no tags, so none are read. A bridge that is too old to report favorites leaves the tag as it is.
- **The audio's change time.** `changed_at` is when the audio file last changed on the Mac, not when you renamed the recording or moved it to another folder in Voice Memos.

## Add it

1. On the Mac, start the Apple bridge, and give it Full Disk Access.
2. Install the plugin: `marfa plugins install apple-voice-memos`.
3. Assign it to the Mac's connector host: `marfa plugins assign apple-voice-memos --host <host>`.
4. Approve the plugin and store its key in one step: `apple-bridge approve apple-voice-memos | marfa plugins secret apple-voice-memos apple_bridge_key`.

## Settings

| Setting                              | Default | What it does                                                                          |
| ------------------------------------ | ------- | ------------------------------------------------------------------------------------- |
| `apple_bridge_key`                   | None    | The plugin's key from `apple-bridge approve apple-voice-memos`. Required, and secret. |
| `apple_voice_memos_confirm_archives` | None    | Confirms one large batch of archives, for one run.                                    |

The bridge's port isn't a setting of the plugin. The connector uses the port that the bridge's own settings name, so set another with `apple-bridge port <n>` alone.

## Read more

- The bridge's protocol: [withmarfa/apple-bridge](https://github.com/withmarfa/apple-bridge), `docs/protocol.md`.
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
