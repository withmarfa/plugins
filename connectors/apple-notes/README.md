# Apple Notes

Keeps Apple Notes on a Mac in step with Marfa. The connector reads Notes through the Apple bridge, the program on the Mac that holds Full Disk Access, and never touches Notes' files itself. It reads only: Marfa never changes a note, folder or attachment in Notes.

## What it brings

| Kind     | Type                 | What it is                                                 |
| -------- | -------------------- | ---------------------------------------------------------- |
| `note`   | `apple.notes.note`   | A note, from every folder of every active account. A note. |
| `folder` | `apple.notes.folder` | A folder of notes. A collection its notes join.            |
| `file`   | `apple.notes.file`   | A file attached to a note. Its bytes are stored in Marfa.  |

Each run reads the whole library from the bridge in one snapshot, and writes only what changed. A run that the bridge can't answer whole fails and archives nothing: the bridge unavailable, not running, a program on its port that isn't the bridge, or Notes' own store busy for longer than the run waits.

| In Notes                 | In Marfa                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| First line               | `title`. A note with no title reads as "Untitled note".                                                             |
| The rest of the note     | `body`, as Markdown.                                                                                                |
| Hashtags                 | Marfa tags.                                                                                                         |
| A pinned note            | Marfa's `favorite` tag.                                                                                             |
| A link to another note   | A `references` connection to that note's row, where Marfa reads that note too.                                      |
| A note's folder          | An `in-collection` connection to the folder's row, and `folder_id` and `folder`.                                    |
| A folder inside a folder | A `child-of` connection to the parent folder's row.                                                                 |
| Dates                    | `started_at` and `edited_at`, and the item's `occurred_at` and `changed_at`.                                        |
| Account                  | `account_id` and `account_name`.                                                                                    |
| A shared note or folder  | `shared`.                                                                                                           |
| A locked note            | `locked`, and the title and dates only. Its text is never read, and a note that becomes locked loses its body here. |
| An attachment            | A file row `attached-to` its note, with `title` as its name and the bytes in `blob_ref`.                            |

Marfa tags and the favorite on a note follow Notes: a tag you add in Marfa stays, and a tag you remove in Marfa comes back at the next run while Notes still holds it. Smart folders and Recently Deleted aren't read, and the folders of an inactive account aren't either.

## What happens when something is missing

- **A note, folder or file gone from Notes** is archived, with its files, and comes back active when Notes serves it again. Deleting a note in Notes moves it to Recently Deleted, which the bridge doesn't serve, so it is archived too.
- **Notes can't read a note's text.** Marfa keeps the body it last held, and one condition, `body-unreadable`, says how many notes this holds for. A body is never blanked.
- **Notes can't list a note's attachments.** Its files stay as they are, under one condition, `attachments-unreadable`.
- **A bridge that is unavailable is not an empty library.** The run fails and nothing is archived.
- **Large batches.** A run that would archive every note, folder or file, or more than 20 and more than a quarter of them, holds the batch until you set `apple_notes_confirm_archives` to the value its condition names.
- **Another Apple Account.** When an account the connector read from is gone or inactive, it reads nothing and stops with exit code `4` until you set `apple_notes_confirm_accounts` to the value its message names.
- **A busy Notes store.** While the bridge hashes attachments it answers that it is busy. The run waits and tries again, up to five times, then fails.

## Known limits

- **Read only.** Changes in Marfa don't reach Notes, and an edit you make in Marfa to a field that comes from Notes, such as a note's title or body, is put back from Notes at the next run.
- **Attachments** are fetched on the first run in full and again only when a file's bytes change. A large library takes longer at the first run.

## Add it

1. On the Mac, start the Apple bridge, and give it Full Disk Access.
2. Install the plugin: `marfa plugins install apple-notes`.
3. Assign it to the Mac's connector host: `marfa plugins assign apple-notes --host <host>`.
4. Approve the plugin and store its key in one step: `apple-bridge approve apple-notes | marfa plugins secret apple-notes apple_bridge_key`.

## Settings

| Setting                        | Default | What it does                                                                    |
| ------------------------------ | ------- | ------------------------------------------------------------------------------- |
| `apple_bridge_key`             | None    | The plugin's key from `apple-bridge approve apple-notes`. Required, and secret. |
| `apple_bridge_port`            | `47219` | The port the bridge listens on.                                                 |
| `apple_notes_confirm_accounts` | None    | Confirms one change of Apple accounts, for one run.                             |
| `apple_notes_confirm_archives` | None    | Confirms one large batch of archives, for one run.                              |

## Read more

- The bridge's protocol: [withmarfa/apple-bridge](https://github.com/withmarfa/apple-bridge), `docs/protocol.md`.
- A check against the real bridge: [`live/README.md`](./live/README.md).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
