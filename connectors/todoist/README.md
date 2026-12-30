# Todoist

Reads the tasks of one Todoist account into Marfa through the Sync API, and carries changes made to those tasks in Marfa back to Todoist.

## What it brings

| Kind   | Type           | Carries changes back |
| ------ | -------------- | -------------------- |
| `task` | `todoist.task` | Yes                  |

## Due dates and time zones

A task's `timezone` names the zone its due date is read in. A time Todoist fixes in a zone names that zone. A floating time, which Todoist keeps at the same clock time wherever you are, and a whole-day date are read in the account's zone and name it; when the account's zone changes, the connector reads them again in the new one. A repeat Todoist's words state exactly is written as the core `recurrence` in that zone, so it keeps its clock time across a change of the clocks.

A due date set in Marfa as a date is that day in Todoist. An instant with `precision` `day` is its day in the task's `timezone`, or in UTC without one. Where your mapping leaves `precision` out, an instant is a time, unless it starts a day in that zone, which makes it that whole day. Where your mapping leaves `timezone` out, both use the account's zone.

Moving the due date in Marfa keeps the time floating, or fixed in its zone, as Todoist holds it. Changing the `timezone` in Marfa fixes the time in the new zone at the same moment. Clearing the `timezone` sends nothing.

## Tags

A task's Todoist labels are its Marfa tags, in both directions. A tag added or removed in Marfa is added to or removed from the task's current labels one at a time, so a label someone gave the task in Todoist since is kept. Marfa refuses a few tags (`favorite`, `conflicted-copy`, a blank name, `.`, `..`, and names over 128 characters); a label with one of those names stays in Todoist and is left out of Marfa. The old `labels` field is no longer written: the next write of each task on `todoist.task` clears it, unless the mapping keeps the tags in it. With the default, `tags: marfa`, each label reaches Marfa as a tag, so nothing is lost. If you map `tags` to `none`, the old `labels` values are cleared and kept nowhere in Marfa: they stay in Todoist only. If you map `tags` to a field, the tags go to that field, and `labels` is still cleared unless it's the field you chose. A task you make in Marfa is made in Todoist with its tags as its labels, and a task you restore from the bin in Marfa is made again with the tags it holds.

## A change made in both places

The run that sends a change made in Marfa also brings in what changed in Todoist before it.

When you change a task in Marfa and Todoist changes the same field before the next run, the later change wins. Where Todoist's is later, the task takes Todoist's value and your change is kept as a conflicted copy: a row tagged `conflicted-copy` beside the task, holding the task as you left it, with a condition that names it. Copy what you need into the task in Todoist, then put the copy in the bin. The connector never makes a conflicted copy in Todoist, even if you remove its tag.

The connector asks Todoist for the task again just before it sends a change. If the same field changed there since the run read it, the later change wins in the same way. If Todoist changes the field once more in that moment, your change waits for the next run, and a condition names the task.

## A repeating task

Completing a repeating task in Marfa completes the date that the task shows, and Todoist moves the task to its next date. The next run brings that date into Marfa with the task open again.

- **Completed in both places.** If the same date was also completed in Todoist, or Todoist took the change and its answer was lost, the connector completes nothing more. The task comes back open on the next date.
- **Moved in Todoist.** The connector can't tell a completion in Todoist from a new date there, because both only change the due date. So if you give the task any other date in Todoist before the run, a later or an earlier one, or another time on the same day, the connector doesn't complete it. The task comes back open on that date, and you can complete it again.
- **What the run says.** When the connector leaves a completion out in this way, the run's summary names the item and the date that Todoist has. It also names the date that you completed, if your mapping keeps the due date.
- **A new date with it.** If you change the date and complete the task before the next run, the task moves to your date and is completed there, so the next date follows yours. If the date changed in Todoist as well, the task isn't completed, and the later of the two dates wins, as for [any change on both sides](#a-change-made-in-both-places).
- **A repeat that Todoist can't read.** Todoist keeps words it can't read as those of a date that is due once. If you change a task's repeat in Marfa to such words, the connector gives the task its old repeat again, and a condition says that Todoist couldn't read the words in `recurrence_text`. The words stay in Marfa until you correct them.
  - If you also complete the task, the connector completes it only once it has its old repeat, so the task moves to its next date. A task that didn't repeat before stays open until you correct the words.
  - If Todoist's answer is lost, the next run gives the task its old repeat, as long as the words in Marfa are still the same. If someone completed the task in Todoist meanwhile, it stays completed and the condition says so: reopen it, and it repeats again. If someone gave it a new date or another repeat there, Todoist's change stays.
- **What can still happen.** Todoist completes a task, not a date of it, so the connector reads the task again right before it completes it. If you complete the task in Todoist in the moment between the two, the task moves on by two dates.

## The bin and a restore

A task you put in the bin in Marfa is deleted in Todoist, which has no bin of its own. Just before the delete, the connector reads the task again. It keeps what someone changed in Todoist since the last run, and what your mapping leaves out of Marfa. When you restore the task, the connector makes it again in Todoist from the row and from what it kept, and the row shows the changes too.

- **What comes back.** The name, description, priority, labels, due date with its repeat and time zone, deadline, duration, project, section, parent task, order and completion, with its time. A field that you change or clear in Marfa after the bin goes to Todoist as you left it. If a field changed on both sides before the bin, the later change wins, as in any run.
- **Subtasks.** Todoist deletes them with the task, and the next run archives their rows. Restoring the task makes only the task again. To bring back a subtask, unarchive its row: it's made again from what the row holds.
- **A task with subtasks that Marfa couldn't bring back.** The connector doesn't delete a task if one of its subtasks holds details that your mapping leaves out, or a deadline or duration, which Marfa has no field for. It also doesn't delete it if Todoist refuses to list its completed subtasks. A condition names the task. To delete the task and its subtasks, delete it in Todoist.
- **A subtask that Marfa hasn't read yet.** If a subtask was added, changed or completed in Todoist since Marfa last read it, the delete waits until Marfa has the subtask as Todoist does, usually after one or two runs. A condition names the subtask, and what changed on it. If the condition stays because Marfa refuses the change, another condition says why: correct it in Todoist. If it stays for another reason, such as when you purged the subtask's row while the connector was read only, delete the task in Todoist. The connector can't see a subtask that was completed more than 12 weeks ago, so such a subtask is deleted with its task. The same goes for the completed subtasks of a task with no open ones when Todoist refuses to list them.
- **What doesn't come back.** Comments, attachments, reminders, the assignee, the activity history and the date the task was added. The new task has a new ID in Todoist.
- **A task that stays in Todoist.** If your mapping leaves out details that are too long to keep, such as a long description, the connector doesn't delete the task, and a condition names those details. The same goes for a change made in Todoist just before the bin that's too long to keep, such as a description of more than about 8,000 characters. In that case, restore the task, let a run bring the change to Marfa, and put the task in the bin again.
- **Deleting such a task for good.** The condition stands until you restore the task, which changes nothing in Todoist. If the task is open in Marfa, what someone changed in Todoist while it was in the bin then reaches Marfa. If you delete the task for good in Marfa, or Marfa empties it from the bin, the connector deletes it in Todoist, with its subtasks.
- **A completed task that comes back open.** If Todoist refuses to complete the new task, the condition `restored-open` says that it's open.
- **A place that's gone.** If the parent task, section or project is gone, the condition `restored-elsewhere` says where the task was made instead.
- **A task already in the bin.** For a task that was deleted before the connector kept anything, the condition `restored-without` names the details that your mapping leaves out and that aren't known.

## A large batch of deletes

Moving a task to the bin in Marfa, or purging it, deletes the task in Todoist, and Todoist deletes its subtasks with it, completed ones included. Before a run sends any delete, the connector counts what the run's trashes and purges would delete, subtasks included, for each project and for the account. A run that would delete more than 20 tasks and more than a quarter of a project or of the account, or more than 100 tasks whatever their share, deletes nothing in Todoist and stops with the condition `deletes-held`. Until the batch is settled, nothing else is sent to Todoist and nothing is read from it. A project or the account is counted as its open tasks and the completed tasks the batch would delete. A task that stays in Todoist because Marfa couldn't bring back its subtasks isn't counted. A task that Todoist has already deleted isn't counted either, so purging rows whose tasks a confirmed batch deleted isn't held. A run asks Todoist about at most 200 tasks that aren't open and counts the rest, so purging more than 200 such rows at once can be held, and confirming that batch deletes nothing more in Todoist.

The connector learns which completed subtasks a delete takes from Todoist's list of completed tasks, which holds only the tasks completed in the last 12 weeks. A subtask completed before then isn't counted, though Todoist still deletes it with its parent. Completed subtasks can also go uncounted where Todoist refuses to list a project's completed tasks, and under a task beyond the 200 that a run asks about.

To delete the batch, set the value the condition names:

```sh
marfa plugins settings todoist --set todoist_confirm_deletes=<value>
```

The batch is deleted at the next scheduled run, or at once with `marfa plugins run todoist`. The value confirms that batch once. A later batch needs the new value its own condition names, even if you leave the setting as it is. To keep the tasks instead, restore all their rows from the bin in Marfa. If you restore only some, the rest still wait, however few, and the condition names a new value for them.

## When Todoist's answer to a change is lost

Todoist skips a command whose `uuid` it already ran, even after somebody undoes the change. The connector makes the `uuid` of a change from what it sends, from the version of the item in Marfa and from the task as Todoist holds it. So a change that Todoist never got is sent again as the same command, unless the item changed since. If you undo a change in Todoist before the next run, the change you made in Marfa is a new command, and both sides end up the same.

## When Todoist's answer to a create is lost

A task you make in Marfa is sent to Todoist as a command with a `uuid` and a `temp_id`. The connector saves both in its outbound journal before it sends the command. If the connection drops before the answer arrives, the next run sends the saved command again. Todoist skips a command whose `uuid` it already ran and answers with the task it made, so the row is linked to that task and no second task is made. Todoist keeps a `uuid` for at least 14 days, so a command sent again after longer than that can make a second task.

While a create has no answer, the connector does not read Todoist in full, because a task made by the lost command cannot yet be told from one made in Todoist. The run reports the condition `create-unanswered`, and the next run reads Todoist once the task is linked. Until then, the connector reads only the tasks you change in Marfa, each before it sends your change. It takes them in turn, at most 200 a run, and stops for that run at one that Todoist fails to answer for. A change to a task in a project that Todoist doesn't list as in use waits for the create to be settled, and a condition names the task. A change you make to the row after a failed create reaches Todoist one run later.

The wait ends after 14 days from the first run that waited, since Todoist then forgets the `uuid` and the task the create made can no longer be linked. The connector then reads again, reports `create-unanswered-expired` with the row's ID, and a task that create made may be read as a second row. While Read only is on, a create without an answer is kept and never sent again, and the connector reads no task until you settle it: the run reports `create-suspended`. Turn Read only off, and the next run links the task and reads.

## Add it

1. Install the plugin: `marfa plugins install todoist`.
2. Assign it to a connector host: `marfa plugins assign todoist --host <host>`. The host mints the connector's key.
3. Store your Todoist API token: `marfa plugins secret todoist todoist_api_token`.
4. To try it against a real account without writing back, set `marfa plugins settings todoist --set todoist_read_only=true`. When you turn it off again, nothing you did in Marfa before that is sent to Todoist.
5. Optionally map the kind to your own type and tier: `marfa plugins mapping show todoist`, then `marfa plugins mapping set todoist <file>`.

## Read more

- Marfa's docs: [Todoist](https://docs.marfa.so/catalog/connectors/todoist), and [Give a connector its settings and secrets](https://docs.marfa.so/use/connector-settings).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
