# Apple Notes

Keeps Apple Notes on a Mac in step with Marfa. The connector reads and writes Notes through the Apple bridge, the program on the Mac that holds Full Disk Access, and never touches Notes' files itself. Notes come in and go back out; folders and attachments only come in. To keep Notes read only, set `apple_notes_read_only` to `true`. When you set it back to `false`, nothing you did in Marfa before that is sent to Notes.

## What it brings

| Kind     | Type                 | What it is                                                 |
| -------- | -------------------- | ---------------------------------------------------------- |
| `note`   | `apple.notes.note`   | A note, from every folder of every active account. A note. |
| `folder` | `apple.notes.folder` | A folder of notes. A collection its notes join.            |
| `file`   | `apple.notes.file`   | A file attached to a note. Its bytes are stored in Marfa.  |

Each run reads the whole library from the bridge in one snapshot, and writes only what changed. A run that the bridge can't answer whole fails and archives nothing: the bridge unavailable, not running, a program on its port that isn't the bridge, or Notes' own store busy for longer than the run waits.

| In Notes                 | In Marfa                                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| First line               | `title`. A note with no title reads as "Untitled note".                                               |
| The rest of the note     | `body`, as Markdown.                                                                                  |
| Hashtags                 | Marfa tags.                                                                                           |
| A pinned note            | Marfa's `favorite` tag.                                                                               |
| A link to another note   | A `references` connection to that note's row, where Marfa reads that note too.                        |
| A note's folder          | An `in-collection` connection to the folder's row, and `folder_id` and `folder`.                      |
| A folder inside a folder | A `child-of` connection to the parent folder's row.                                                   |
| Dates                    | `apple_notes_created_at` and `apple_notes_updated_at`, and the item's `occurred_at` and `changed_at`. |
| Account                  | `account_id` and `account_name`.                                                                      |
| A shared note or folder  | `shared`, and each note it covers marked read only in Marfa, with the reason.                         |
| A locked note            | `locked`, the title and dates only, and the note marked read only. See [Locked notes](#locked-notes). |
| An attachment            | A file row `attached-to` its note, with `title` as its name and the bytes in `blob_ref`.              |

Smart folders and Recently Deleted aren't read, and the folders of an inactive account aren't either.

## What Marfa changes in Notes

Notes can take only some kinds of change from another program, so Marfa sends only those, each as its own small write. Before it sends text, for a new note or added to one, Marfa checks that the text uses only forms Notes stores as written. After it adds text to a note, it reads the note back to check that Notes holds the text sent, setting aside blank lines and spaces at the ends of lines:

| In Marfa                                                     | In Notes                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A new `apple.notes.note` with a `title`                      | A new note, in the folder its `in-collection` connection names, or the default one.                                                                                                                                                                         |
| Text added at the end of `body`                              | The text, added at the end of the note.                                                                                                                                                                                                                     |
| Text added at the start of `body`                            | The text, added after the note's title.                                                                                                                                                                                                                     |
| A new `- [ ] item` line after the last checklist item        | A new checklist item, after the note's last one.                                                                                                                                                                                                            |
| A tag added or removed                                       | The hashtag, added or removed.                                                                                                                                                                                                                              |
| The `favorite` tag added or removed                          | The note pinned or unpinned.                                                                                                                                                                                                                                |
| The `in-collection` connection moved to another folder's row | The note moved to that folder, in the same account. Where it was moved in Notes too, the move made in Marfa stands, with a condition that names the other folder. A note that you take out of its folder and put in no other stays there, with a condition. |
| The item put in the bin                                      | The note moved to Recently Deleted.                                                                                                                                                                                                                         |
| The item restored from the bin                               | The same note brought back from Recently Deleted. A note is never made again.                                                                                                                                                                               |

Marfa makes a new note, or writes a note's text, only once its row has been left alone for 2 minutes, so a note being typed in Marfa reaches Notes once, not at each pause. A condition says how many changes wait. Tags, the pin, a move and the bin don't wait.

A new note whose text uses a form Notes would store another way, as listed below, isn't made. The row stays in Marfa, and a condition says why.

Marfa doesn't send any other change. It keeps Notes as it is, puts the row back, and keeps what you changed as a conflicted copy beside it, tagged `conflicted-copy`. Copy what you need into the note in Notes, then put the copy in the bin. This happens for:

- Text changed or removed anywhere in the note, a checklist item ticked, or text added in the middle. Each non-blank line counts as one line of the note, so a line typed under the last line is text added at the end.
- Text added in a form Notes would store another way, such as a `*` or `+` bullet, an underscore, an angle bracket, a square bracket outside a link, a bare link, an image, a divider or an indented line. Tables, headings, quotes, numbered lists, `-` bullets, checklists, links, bold, italic, strikethrough and fenced code blocks are stored as written.
- A line of tags only, such as `#urgent`, which Notes keeps as plain text, not as tags. Add tags as tags in Marfa.
- A change to the title, the note's first line.
- A change to a note whose body holds an attachment placeholder, such as `[Image: IMG_0001.jpeg]`.
- A change to text the note changed in Notes while it waited.
- Text that reached Notes but that Notes stored differently from how it was written. The text Notes stored stays in Notes.
- A change Notes refuses, such as a title that two notes share.

Marfa reads each change to a note's text against the text Marfa and Notes last agreed on, which it finds in the item's version history, so a change waiting when the connector starts again is still sent. When the history no longer holds that text, Marfa can't tell what the change added, so it sends nothing, the row keeps your change, and a condition says why. Once the note changes in Notes, your change is kept as a conflicted copy.

A tag that Notes holds inside other text, such as `#work` in a sentence, can't be removed without changing that text, so Marfa puts the tag back and a condition says why.

Notes adds a tag's line, such as `#work`, to the note's text when Marfa adds the tag. Marfa knows that line is its own, so a change you make to the text is still sent, whether or not the row shows the line yet. A tag's line added in Notes, or typed in Marfa, is text like any other.

### Notes Marfa never changes

Marfa marks these notes read only, and shows the reason beside each one. Marfa never writes to them, and keeps a conflicted copy of a change you make to one, even from an app that lets you change a read-only item:

| Note                                                           | Reason                           |
| -------------------------------------------------------------- | -------------------------------- |
| A locked note                                                  | "The note is locked in Notes."   |
| A note in a shared folder                                      | "The folder is shared in Notes." |
| A shared note                                                  | "The note is shared in Notes."   |
| A note outside the iCloud account, such as one on the Mac only | "The note is not in iCloud."     |

A note that stops being locked or shared loses the mark at the next run.

Marfa never deletes a note for good. A note purged in Marfa stays in Notes, and a run that would put more than 20 notes and a quarter of a folder, or more than 100 notes whatever their share, in Recently Deleted holds the batch until you set `apple_notes_confirm_deletes` to the value its condition names.

## Locked notes

A locked note comes into Marfa by its title and dates only, marked read only. Marfa never reads the text of a locked note. When a note becomes locked, Marfa removes the unlocked text it held: it purges the note's row, which removes the row with its files, its history and its connections, and the locked note comes in as a new row at a later run. A note with files and no text is purged the same way, and a note with neither becomes the locked note's row in place. Each run that reads the whole library works out what to do from what Notes and Marfa hold at that moment, and from what the run before it kept in the connector's state.

How the connector finds the note depends on how Notes locks it:

- **The note keeps its identifier.** The connector purges the row, and the locked note comes in at the run after.
- **The note gets a new identifier.** Notes may lock a note by making a new note, so the unlocked note vanishes and a locked one with the same title appears in the same folder. Marfa pairs the row of the note that vanished with the locked note, purges the row, and the locked note comes in at the run after. A pair needs one vanished row and one locked note with that title and folder, and the locked note must be new since the run before, so a locked note that only shares a title with a note deleted in Notes is never taken for it. When the connector can't tell which note was locked, because two new locked notes or two vanished notes share the title, or the locked note was already there, it archives the vanished rows as usual and keeps their text and files. The connector keeps each pair in its state, through a run in which Marfa refuses one of the connector's writes, until the row or the locked note is gone, the row takes the identifier of the note Notes unlocked, or Notes unlocks the note while the row is in the bin.

Which rows Marfa purges:

- **A row only the connector wrote** is purged, with the files only the connector wrote. A file someone changed in Marfa stays in the bin.
- **A row someone changed in Marfa**, such as one you edited or tagged, or whose state you or another app moved, such as one you archived and restored, is put in the bin and stays there whole, old text and files included, because Marfa purges a row for a connector only when that connector alone wrote it. The condition `purge-refused:<id>` says so at the run that puts it there.
- **A large batch.** A purge counts with the run's archives. When a run holds a large batch of archives, the purge waits with it, and the text stays until you set `apple_notes_confirm_archives`, which confirms both.
- **More than 1,000 rows.** A run purges at most 1,000 rows. The condition `purges-waiting` says how many wait, and the runs after purge them. Where the purges were held, the value that confirms them covers those runs too.

Marfa leaves every other row of a locked note as it is, raises no condition for it and writes nothing of it to Notes:

- **A row in the bin**, whoever put it there. It stays until you purge or restore it, or the bin's retention ends. A row that Marfa put there because Notes locked the note also comes back once Notes unlocks it, unless the lock gave the note a new identifier.
- **A row you restore from the bin** after Marfa put it there because Notes locked the note. It keeps its text and files.
- **A row another source wrote**, such as a note you made in Marfa that the connector then made in Notes.

While one of these rows stands for the locked note, the locked note stays out of Marfa. A change you make to the row, its text, tags or favorite, stays in Marfa: it isn't sent to Notes and no condition is raised, and Notes keeps the note locked. So does a change made before Notes locked the note that the connector hadn't sent yet, and a change kept while you put the row in the bin and restore it. Once you unlock the note in Notes, the row syncs with it again. A row that stood for a note locked under a new identifier takes the note's new identifier at the next run that reads the whole library, so the note doesn't come in as a second row. Then:

- **Notes' text changed after your change.** Notes' text replaces the row's, and your latest text is kept as a conflicted copy, with a condition, `conflict-lost`, that names it.
- **Notes' text is as it was when Notes locked the note.** Your change is sent to Notes as any other change, and there is no copy.
- **You changed nothing.** There is no copy.

Tags and the favorite you changed meanwhile are sent to Notes once it unlocks the note. Once you purge the row, Marfa treats the locked note as one you removed, and it comes in once it changes in Notes. Once you purge a row that stood for a note locked under a new identifier, the locked note comes in at the next run.

When Notes unlocks a note whose row was purged, the note's row takes its text again and its files come back as new rows.

When Notes unlocks a note locked under a new identifier while the row that stood for it is in the bin, the unlocked note comes in as its own row. Restoring the old row then brings back nothing in Notes: Marfa doesn't restore the note it held from Recently Deleted, says so once with the condition `declined:<id>`, and archives the row with its text and files, as for any note gone from Notes.

Marfa remembers the notes and files it purged, about the last 1,000, so that each comes back without waiting for a change in Notes. Past that, it forgets the oldest first, and a file before its note. A note it forgot comes in once it changes in Notes, as a note you purged does. A file it forgot stays out of Marfa, since Notes gives a file no date of change, and the run's summary counts it among the entries that name rows purged in Marfa.

## What happens when something is missing

- **A note, folder or file gone from Notes** is archived, with its files, and comes back active when Notes serves it again. Deleting a note in Notes moves it to Recently Deleted, which the bridge doesn't serve, so it is archived too.
- **A change Marfa sent whose answer was lost** is sent again at the next run with the same request, so the bridge makes it once.
- **A note you put in the bin and then recover in Notes.** Recover it from Recently Deleted, and its row leaves Marfa's bin at the next run, with its files and the condition `revived:<id>`. If you delete the row for good in Marfa before that run, the note stays in Notes, with the condition `declined:<id>`.
- **A note you put in the bin whose delete got no answer.** If the next run finds the note in Notes, changed since the delete was sent, the note stays there and its row leaves the bin, since you may have recovered it on your phone. If it shows no change, the connector sends the delete again. So a note that you recovered can go to Recently Deleted once more if Notes shows nothing new of it. Recover it again, and it stays.
- **A note you put in the bin before the bridge said whether it was made.** The connector deletes a note only if the bridge has named it as the one it made. Any other note of the same title in the same folder might be yours, so it stays. If no other item has it, the condition `apple-notes-left:<id>` says so. If it comes into Marfa as an item you don't want, put that in the bin to delete it.
- **An edit sent as several writes that stopped part way**, such as text added at both the start and the end, sends only what is left at the next run of the same connector process, and the note isn't read from Notes until the edit finishes, is declined or is undone in Marfa. When the rest is declined, the message says which part already reached Notes, and the conflicted copy holds the whole edit. When you undo the edit in Marfa instead, what already reached Notes stays in the note and shows in Marfa again. The condition `undone-in-part:<id>` says what that is, so that you can delete it in Notes. The condition clears with the next run, though the text is still there.
- **Notes can't read a note's text.** Marfa keeps the body it last held, including that of a note that was archived and comes back, and one condition, `body-unreadable`, says how many notes this holds for. A body is never blanked, under any mapping: a template that reads `body` leaves its field as it is. A change you make to such a note's text in Marfa stays in Marfa, and is sent once Notes can read the text. Until then, the condition `edit-waits:<id>` says so on every run. Tags, the pin and a move to another folder still reach Notes. If the text then differs from what Marfa and Notes last agreed on, it is handled as any change made in both places.
- **Notes can't list a note's attachments.** Its files stay as they are, under one condition, `attachments-unreadable`.
- **A bridge that is unavailable is not an empty library.** The run fails and nothing is archived.
- **Large batches.** A run that would archive every note, folder or file, more than 20 and more than a quarter of them, or more than 100 of them, holds the batch until you set `apple_notes_confirm_archives` to the value its condition names.
- **Another Apple Account.** When an account the connector read from is gone or inactive, it reads nothing and stops with exit code `4` until you set `apple_notes_confirm_accounts` to the value its message names.
- **A busy Notes store.** While the bridge hashes attachments it answers that it is busy. The run waits and tries again, up to five times, then fails.

## Known limits

- **Only some changes reach Notes.** See [What Marfa changes in Notes](#what-marfa-changes-in-notes). Folders and attachments are read only.
- **A change made in both places.** When a note changes in Notes while a change made in Marfa waits, the later change wins. When Notes' change is the later one, Marfa's change isn't sent: the row takes Notes' text, your change is kept as a conflicted copy, and a condition, `conflict-lost`, names the copy.
- **The connector starts again in the middle of an edit sent as several writes.** It no longer knows which part reached Notes, so the text Notes holds is the later change and the rest of the edit isn't sent. The whole edit is kept as a conflicted copy, and a condition, `conflict-lost`, names it.
- **A new note's tags and pin** reach Notes at the run after the note is made, because Notes needs a few seconds before it takes them.
- **The connector starts again after it adds a tag.** It no longer knows which tag line in the note's text is its own. Where the row doesn't show that line, as on a note made in Marfa with tags, your next change to the text isn't sent: it's kept as a conflicted copy, and the row takes Notes' text. Changes after that are sent as usual.
- **Attachments** are fetched on the first run in full and again only when a file's bytes change. A large library takes longer at the first run.
- **The connector's state is deleted.** The connector knows which locked notes are new, and which rows stand for them, only from its state:
  - A note locked under a new identifier is paired with nothing until a run has read the whole library, so the vanished note's row is archived with its text and files, and the locked note comes in as a new row. This includes a row that stood for such a note when the state was deleted. A library with so many locked notes that their identifiers pass 64 KiB is treated the same way.
  - A row you restored from the bin for a note that kept its identifier is put in the bin once more, with `purge-refused:<id>`. Nothing is destroyed: restore it again, and it stays.

## Add it

1. On the Mac, start the Apple bridge, and give it Full Disk Access.
2. Install the plugin: `marfa plugins install apple-notes`.
3. Assign it to the Mac's connector host: `marfa plugins assign apple-notes --host <host>`.
4. Approve the plugin and store its key in one step: `apple-bridge approve apple-notes | marfa plugins secret apple-notes apple_bridge_key`.

## Settings

| Setting                        | Default | What it does                                                                    |
| ------------------------------ | ------- | ------------------------------------------------------------------------------- |
| `apple_bridge_key`             | None    | The plugin's key from `apple-bridge approve apple-notes`. Required, and secret. |
| `apple_notes_confirm_accounts` | None    | Confirms one change of Apple accounts, for one run.                             |
| `apple_notes_confirm_archives` | None    | Confirms one large batch of archives, for one run.                              |
| `apple_notes_confirm_deletes`  | None    | Confirms one large batch of notes put in Recently Deleted, for one run.         |
| `apple_notes_read_only`        | `false` | When `true`, Marfa changes nothing in Notes.                                    |

The bridge's port isn't a setting of the plugin. The connector uses the port that the bridge's own settings name, so set another with `apple-bridge port <n>` alone.

## Read more

- The bridge's protocol: [withmarfa/apple-bridge](https://github.com/withmarfa/apple-bridge), `docs/protocol.md`.
- A check against the real bridge: [`live/README.md`](./live/README.md).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
