# Apple Reminders

Keeps Apple Reminders on a Mac in step with Marfa both ways. The connector reads and writes Reminders through the Apple bridge, the program on the Mac that holds Full Disk Access and access to Reminders, and never touches Reminders' files itself. A shared list is read and never written.

## What it brings

| Kind       | Type                       | What it is                                                   |
| ---------- | -------------------------- | ------------------------------------------------------------ |
| `reminder` | `apple.reminders.reminder` | A reminder, from every list of every active account. A task. |
| `list`     | `apple.reminders.list`     | A list of reminders. A collection its reminders join.        |

Each run reads the whole library from the bridge in one snapshot, and writes only what changed. A run that the bridge can't answer whole fails and archives nothing: the bridge unavailable, not running, or a program on its port that isn't the bridge.

| In Reminders                             | In Marfa                                                                                                                                                                                                       |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Title                                    | `title`. A reminder with no title reads as "Untitled reminder".                                                                                                                                                |
| Notes                                    | `description`, as plain text.                                                                                                                                                                                  |
| Done                                     | `status` `completed` with `completed_at`, or `not_started`.                                                                                                                                                    |
| Due date with no time                    | `due_at` as a calendar date, such as `2031-03-14`, with `precision` `day`. It's the same day in every time zone.                                                                                               |
| Due date with a time                     | `due_at` as an instant, with `precision` `time` and the zone in `timezone`.                                                                                                                                    |
| Due time with no zone                    | `due_at` as the instant that time is in the Mac's zone, with the Mac's zone in `timezone`. Reminders calls this a time that floats. When the Mac's zone changes, the next run states it again in the new zone. |
| Priority                                 | `priority` `high` (1 to 4), `medium` (5) or `low` (6 to 9), and none for 0.                                                                                                                                    |
| URL                                      | `url`.                                                                                                                                                                                                         |
| Tags                                     | Marfa tags.                                                                                                                                                                                                    |
| Flag                                     | Marfa's `favorite` tag.                                                                                                                                                                                        |
| List                                     | An `in-collection` connection to the list's row, and `list_id`.                                                                                                                                                |
| Parent reminder                          | A `child-of` connection to the parent's row.                                                                                                                                                                   |
| Section                                  | `section`, the section's name, and `section_id`.                                                                                                                                                               |
| Repeat rule                              | `repeats`, in words, and `recurrence` where the rule can be stated exactly, advancing in `timezone` (see [Known limits](#known-limits)).                                                                       |
| A list's name                            | The list's `title`.                                                                                                                                                                                            |
| A list's color, sections, group, account | `color`, `sections`, `group` and `group_id`, `account_id` and `account_name`.                                                                                                                                  |
| A shared or read-only list               | `shared`, and the list and each of its reminders marked read only in Marfa, with the reason.                                                                                                                   |

A completed copy that Reminders leaves when you complete a repeating reminder arrives as its own completed reminder, as Reminders shows it. Groups of lists and smart lists aren't items, and the lists of an inactive account aren't read.

## What goes back

A change you make in Marfa reaches Reminders at the next run, which starts within seconds of the change. A change made in Reminders starts a run within one look too, since the connector asks the bridge whether anything changed between runs. A row you make by hand in Marfa is made in Reminders and linked to what Reminders made. Something meant to stay in Marfa belongs in a `core.task` or a `core.collection` instead.

| In Marfa                                    | In Reminders                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A reminder made                             | Made once, with its tags, flag, parent and section, in the list it is in. One in no list goes to the list `apple_reminders_new_list` names, or to Reminders' default list.                                                                                                                                                                      |
| A title, notes, priority or URL edit        | Sent. A value equal to what Reminders holds is never sent.                                                                                                                                                                                                                                                                                      |
| A due date edit                             | Sent in the form above. An instant with `precision` `day` is its day in `timezone`, or in UTC without one. A time keeps the form the reminder has unless `timezone` changes, so a floating time stays floating. A changed `timezone` sends the time in that zone. A new reminder's time is in its `timezone`, or in the Mac's zone without one. |
| `completed` or `not_started`                | Completed or opened.                                                                                                                                                                                                                                                                                                                            |
| `canceled`                                  | Completed, so a cancelled task isn't left open on your phone. The row keeps `canceled`.                                                                                                                                                                                                                                                         |
| `in_progress`                               | Nothing: the reminder stays open, and the row keeps `in_progress`.                                                                                                                                                                                                                                                                              |
| `urgent`                                    | Sent as high. The row keeps `urgent`.                                                                                                                                                                                                                                                                                                           |
| A repeating reminder completed or cancelled | That occurrence is completed, and the row comes back open on the next date at the next run. If the occurrence was completed in Reminders since the last run, nothing more is sent.                                                                                                                                                              |
| A tag added or removed                      | Added or removed one at a time. A tag with a space or `#` is refused, since Reminders would save a different tag.                                                                                                                                                                                                                               |
| `favorite` added or removed                 | The flag set or cleared.                                                                                                                                                                                                                                                                                                                        |
| A move to another list                      | The reminder moves. A reminder is in one list, so where you add a second, it stays in one and the others are taken back, with a condition. A reminder with subtasks isn't moved, since Reminders refuses to move one; the move is declined.                                                                                                     |
| A parent set or cleared                     | The reminder becomes a subtask, in its parent's list, or goes back to the top of its list. Reminders holds one level of subtasks, so a subtask of a subtask is declined.                                                                                                                                                                        |
| A section set, changed or cleared           | Set by name: an exact match first, then one that differs only in letter case. A name the list doesn't have makes the section. A name that matches more than one is declined.                                                                                                                                                                    |
| A reminder trashed                          | Deleted, with its subtasks, into Reminders' Recently Deleted. If the answer to that delete was lost and the reminder is back in Reminders at the next run, it is left there, with a condition, since you may have brought it back on your phone.                                                                                                |
| A reminder purged                           | Nothing more, where its trash already deleted it. A reminder still in Reminders isn't deleted, since it may be one you brought back on your phone: the purge is declined with a condition, and you can delete it in Reminders. So a reminder trashed and purged between two runs stays in Reminders.                                            |
| A reminder restored                         | The same reminder brought back from Recently Deleted into its list. Only one that Reminders no longer keeps there, or that the bridge can't restore while its restore feature is off, is made again, with a condition saying what didn't come back.                                                                                             |
| A list restored                             | Made again, empty, with a condition, where Reminders deleted it, since Reminders can't bring a list back.                                                                                                                                                                                                                                       |
| A list made or renamed                      | Made or renamed.                                                                                                                                                                                                                                                                                                                                |
| A list trashed                              | Deleted only while it holds no reminders, completed ones included, since Reminders deletes a list's reminders with it. Otherwise the change is declined with a condition.                                                                                                                                                                       |

- **Shared lists.** Marfa never changes a shared or read-only list. An edit to a reminder in one, a tag, a create in one, a move into or out of one and a trash are each declined before the bridge is asked, and the edit is put back in Marfa with a condition. A trash isn't put back: the row stays in Marfa's bin and Reminders keeps the reminder. The bridge refuses such a write too.
- **A rich link.** Where Reminders keeps a reminder's URL as a rich link, the connector reads it and doesn't change it. A URL edit in Marfa then raises a condition, and the rest of the change is sent.
- **A write whose answer is lost.** The bridge makes a reminder or list once for each request, so a create whose answer was lost is asked again with the same request at the next run and linked to what it made, never made twice. Until then, the run doesn't read in what the create may have made, and a subtask of it, or a reminder going into it, is made without it and moved under it or into it once the create finishes. A change made on your phone before then to a reminder's title, notes, due date, priority, URL or completion, or to a list's name, is read into Marfa, and a field that also changed in Marfa keeps the later change. A field Reminders didn't show after the first try is sent again as a change, so it is never taken off the row in Marfa.
- **A write the bridge can't confirm.** Where the bridge saves and can't show the result, the connector doesn't count the write as made: the next run reads Reminders again and sends what is still missing. Where the bridge names the reminder or list a create made, the row is linked to it at once, and the next run finishes the create. Until it's finished, the run doesn't read Reminders into that row or archive it, and a subtask of it, or a reminder going into it, waits until the create finishes.
- **A change that half lands.** Where Reminders keeps part of a change and not the rest, or saves a part and doesn't show it in time, the next run sends only the part that's still missing.
- **A reminder made without a part.** Where Reminders makes a reminder but refuses its parent, section, tags or flag, as when the parent moved to another list on your phone while it was made, the reminder is linked as made, with a condition naming the part. A parent is taken back in Marfa, and tags and the flag are sent again at the next run. A section stays on the row as you set it, with none in Reminders, until the row next changes in Marfa. That change takes the section off the row, unless the change is to the section itself.
- **A conflict.** When Reminders changes a reminder after the run read it, the bridge writes nothing, and the next run reads it again and sends what still differs.
- **A feature the bridge turns off.** The bridge writes tags, the flag, subtasks, sections and restores through a private part of macOS, and turns one off when a write of it doesn't show in Reminders. A change that needs it is refused with the bridge's sentence, under one condition for the feature, and the rest carries on.
- **Lost access to Reminders.** Reads carry on, and changes wait under one condition until the bridge has access again.
- **Large batches.** A run that would archive every reminder or list, more than 20 and more than a quarter of them, or more than 100 of them, holds the batch until you set `apple_reminders_confirm_archives` to the value its condition names. A run whose trashes and purges would delete more than 20 reminders and more than a quarter of a list or of the library, or more than 100 whatever their share, sends nothing until you set `apple_reminders_confirm_deletes` the same way.
- **Another Apple Account.** When an account the connector read from is gone or inactive, it reads nothing and stops with exit code `4` until you set `apple_reminders_confirm_accounts` to the value its message names.
- **Read only.** Turn on `apple_reminders_read_only` to send Reminders nothing. When you turn it off again, nothing you did in Marfa before that is sent to Reminders.

### Your own tasks and collections

If you map the `reminder` kind onto `core.task`, or `list` onto `core.collection`, and turn on `owner_items` for it, the connector also carries the tasks or collections you made yourself:

- With `owner_items` on for `reminder` mapped onto `core.task`, every task you have, old ones included, is made in Reminders at the first run, in the default list or the one `apple_reminders_new_list` names.
- With `owner_items` on for `list` mapped onto `core.collection`, every collection you made becomes a list in Reminders.

## A change made in both places

When you change a reminder in Marfa and Reminders changes the same field before the next run, the later change wins. Where Reminders' is later, the reminder takes Reminders' value and your change is kept as a conflicted copy: a row tagged `conflicted-copy` beside the reminder, holding the reminder as you left it, with a condition that names it. Copy what you need into the reminder in Reminders, then put the copy in the bin. The connector never makes a conflicted copy in Reminders, even if you remove its tag.

## Known limits

- **Not carried:** alarms, the start date, Reminders' urgent mark, Early Reminders, attachments and images, and the manual order. The connector writes no alarm, image or repeat rule, though the bridge may give a timed due date it writes an alarm at the due time, as Reminders does.
- **Repeat rules are read only.** `repeats` and `recurrence` are read as the bridge decodes the rule. The bridge was checked against a daily rule only, so weekly, monthly and yearly rules are read by EventKit's numbering of the frequency. `recurrence` is stated only for one rule with no extra parts, no end and no count, and not for a monthly rule past the 28th or a yearly rule on 29 February.
- **Assignments** in a shared list aren't read.
- **A reminder put under a parent in another list** moves to that list in the same write. Whether Reminders keeps the parent after that move is still to be checked on a Mac.

## Add it

1. On the Mac, start the Apple bridge, and give it Full Disk Access and full access to Reminders.
2. Install the plugin: `marfa plugins install apple-reminders`.
3. Assign it to the Mac's connector host: `marfa plugins assign apple-reminders --host <host>`.
4. Approve the plugin and store its key in one step: `apple-bridge approve apple-reminders | marfa plugins secret apple-reminders apple_bridge_key`.
5. Optionally, read everything first with writes off: `marfa plugins settings apple-reminders --set apple_reminders_read_only=true`.

## Settings

| Setting                            | Default | What it does                                                                                                                          |
| ---------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `apple_bridge_key`                 | None    | The plugin's key from `apple-bridge approve apple-reminders`. Required, and secret.                                                   |
| `apple_bridge_port`                | `47219` | The port the bridge listens on.                                                                                                       |
| `apple_reminders_confirm_accounts` | None    | Confirms one change of Apple accounts, for one run.                                                                                   |
| `apple_reminders_confirm_archives` | None    | Confirms one large batch of archives, for one run.                                                                                    |
| `apple_reminders_confirm_deletes`  | None    | Confirms one large batch of deletes, for one run.                                                                                     |
| `apple_reminders_read_only`        | Off     | Sends Reminders nothing.                                                                                                              |
| `apple_reminders_new_list`         | None    | The list a reminder made with no list goes to, by its id or exact name. Reminders' default list when unset. A shared list is refused. |

## Read more

- The bridge's protocol: [withmarfa/apple-bridge](https://github.com/withmarfa/apple-bridge), `docs/protocol.md`.
- A check against the real bridge: [`live/README.md`](./live/README.md).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
