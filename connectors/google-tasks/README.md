# Google Tasks

Keeps the tasks and lists of one Google account in step with Marfa both ways. It signs in to Google through Marfa, with a Web application client you create in your own Google Cloud project. It uses one API, the Google Tasks API, and asks for one permission beyond your account's identity: `https://www.googleapis.com/auth/tasks`.

## What it brings

| Kind   | Type                | What it is                                    |
| ------ | ------------------- | --------------------------------------------- |
| `task` | `google.tasks.task` | A task, from every list of the account.       |
| `list` | `google.tasks.list` | A list of tasks. A collection its tasks join. |

| In Google Tasks                        | In Marfa                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Title                                  | `title`. A task with no title reads as "Untitled task", and a list as "Untitled list".                           |
| Details                                | `body`, exactly as Google keeps it.                                                                              |
| Date                                   | `due_at` as a calendar date, such as `2031-03-14`, with `precision` `day`. It's the same day in every time zone. |
| Deadline                               | `deadline`, a calendar date.                                                                                     |
| Completed                              | `status` `completed` with `completed_at`, or `not_started`.                                                      |
| List                                   | An `in-collection` connection to the list's row, and `list_id`.                                                  |
| Parent task                            | A `child-of` connection to the parent's row.                                                                     |
| What a task was made from              | `links`, such as the email behind it.                                                                            |
| A task assigned in Google Docs or Chat | `assigned_from` (`document` or `space`) and `assigned_url`.                                                      |
| The task's address                     | `url`.                                                                                                           |
| The default list                       | `is_default` on the list.                                                                                        |

A task deleted in Google Tasks is archived in Marfa. **Delete all completed tasks** in Google's app deletes them, so they're archived too.

A task that you delete from Marfa and then restore in Google brings its row out of Marfa's bin on the next run, with a condition that says so. The subtasks that went to the bin with it come back too, in Google as well. If the row was purged before a run saw the restore, the connector leaves the task in Google Tasks, with a condition that names it.

If Google never answers whether it deleted a task, the connector deletes it again only if the task is still as it was just before the delete. If someone restored or changed it in Google by then, it stays, and its row comes out of the bin the same way.

If you restore a deleted task in Marfa and put it in the bin again before a run, and someone then restores it in Google, it stays there too, and its row comes out of the bin. A task that was already back in Google when you put it in the bin is deleted, but it can stay if Google never answered the first delete. An edit made in Google after that counts as a restore, because Google doesn't tell the two apart.

When you delete a task for good in Marfa and it was edited in Google before the next run, it stays and comes back to Marfa, with a condition that names it. The same goes for a subtask you delete for good with the task above it: the connector takes it out from under the task before it deletes the task. What is below that subtask, and wasn't edited, is deleted.

Google sends no notice of a change, and an edit to a task's title, details or date doesn't show on its list. So each run asks every list what changed in it, and between runs the connector asks the same and starts a run when someone changed something in Google. It asks once a minute, or less often for an account with more than 12 lists, so a day of asking stays near 20,000 requests: about every 4 minutes with 50 lists. With more than about 200 lists, changes in Google arrive at the next scheduled run. Once a day, and before it deletes tasks you put in the bin, the connector reads every list whole.

## What goes back

A change you make in Marfa reaches Google Tasks at the next run, which starts within seconds of the change. A task or list you make by hand in Marfa, with one of the types above, is made in Google Tasks. Something meant to stay in Marfa belongs in a `core.task` or a `core.collection` instead.

| In Marfa                                  | In Google Tasks                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A task made                               | Made once, in the list it is in, under its parent. One with a parent goes to the parent's list, and one in no list goes to the default list. Google completes a subtask made under a completed task.                                                                                                                                                                                                                                            |
| A title, body or deadline edit            | Sent. A title over 1,024 characters or a body over 8,192 is refused with a condition, never cut. A task that repeats takes no deadline.                                                                                                                                                                                                                                                                                                         |
| A date edit                               | Sent as a day. See [Dates and times](#dates-and-times).                                                                                                                                                                                                                                                                                                                                                                                         |
| `completed` or `not_started`              | Completed, with `completed_at`, or opened. Google completes a task's subtasks with it.                                                                                                                                                                                                                                                                                                                                                          |
| `canceled`                                | Completed, so a canceled task isn't left open on your phone. The row keeps `canceled`.                                                                                                                                                                                                                                                                                                                                                          |
| `in_progress`                             | Nothing: the task stays open, and the row keeps `in_progress`.                                                                                                                                                                                                                                                                                                                                                                                  |
| A move to another list                    | The task moves with its subtasks and keeps its ID. A task is in one list, so it leaves the one it was in. Where you add several, it goes to one of them, with a condition. Where it was moved in Google Tasks too, the later move stands, with a condition that names the other. If you also put it under a parent in Marfa, it goes to the parent's list. One that you take out of its list and put in no other stays there, with a condition. |
| A parent set or cleared                   | The task goes under the parent, in the parent's list, or to the top level. Google puts nothing under a task that repeats, nor a repeating task under another, nor anything under a task completed in its own app: the connection is put back with a condition. Where the parent changed in Google Tasks too, the one set in Marfa stands, with a condition that names the other, since Google gives such a change no time.                      |
| A subtask moved to another list by itself | It leaves its parent, since Google keeps a subtask in its parent's list.                                                                                                                                                                                                                                                                                                                                                                        |
| A task trashed or purged                  | Deleted, with the subtasks that went to the bin with it. Any other subtask is first taken out to the top level, as is one that Marfa's own clean-up put there. So is one whose purge Marfa's log no longer shows, which then comes back to Marfa.                                                                                                                                                                                               |
| A task restored                           | The same task, brought back and put under its parent again. Only one Google no longer has at all is made again.                                                                                                                                                                                                                                                                                                                                 |
| A task that was assigned to you, trashed  | Nothing, with a condition. Google would delete the original in Google Docs or Google Chat with it.                                                                                                                                                                                                                                                                                                                                              |
| A list made or renamed                    | Made or renamed.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| A list trashed                            | Deleted once you confirm it. See [Deleting a list](#deleting-a-list).                                                                                                                                                                                                                                                                                                                                                                           |
| Anything archived                         | Nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### Dates and times

Google's API gives and takes a day for a task, never a time, even where Google's app shows one. When you set a time in Marfa, Google gets that day, by the clock of the row's `timezone`, or UTC without one. The time stays in Marfa. When you then move the task to another day in Google, the row moves to that day and keeps its time. If both change before the next run, the later change wins. Where Google's is later, the row takes Google's day and keeps the time you set.

### Deleting a list

Google deletes every task in a list with it, the completed ones included, and can bring neither back. So a list you move to the bin stays in Google Tasks, with a condition that names it and the number of its tasks, until you set `google_tasks_confirm_deletes` to the value the condition gives. The delete goes at the next scheduled run, or at once with `marfa plugins run google-tasks`. Everything else carries on meanwhile. If the list gains a task before the delete is sent, the connector asks again.

- The list's tasks are archived in Marfa.
- Restore the list before you confirm, and nothing is deleted. Restore it after, and it's made again, empty, under the name it last had, with a condition. Restore the archived tasks you want back, and each is made again in it.
- Purge the list before you confirm, and it stays in Google Tasks.
- The default list can't be deleted, and a list that holds a task assigned to you isn't: the condition says why.

### When something goes wrong

- **A write whose answer is lost.** An edit, a move and a delete are checked against Google and sent again only where they didn't land. Google has no field for a mark of the connector's own, so a create is looked up by what it holds: the connector looks in the list for a new task with the same content, or one new task with the same title, and links it. What you changed in Marfa and what somebody changed in Google before then both stay, and a field that both changed is settled as a conflict is. Until it has looked, nothing is read in, so the task never shows twice. A task or list you move to the bin before then isn't deleted in Google, because it might be one you typed yourself. The condition `google-tasks-left:<id>` says so. If it comes into Marfa as an item you don't want, put that in the bin to delete it. For the same reason, a task or list that was linked this way stays in Google when you put its item in the bin or delete it for good. The condition `declined:<id>` names it once, and you can delete it in Google Tasks.
- **A conflict.** When a task changes in Google after the run read it, nothing is written, and the next run reads it again. When the same field changed on both sides, the later change wins. Where Google's is later, your change is kept as a conflicted copy in Marfa, with a condition that names it. The copy is never made in Google Tasks.
- **Large batches.** A run that would archive more than 20 tasks and more than a quarter of them, or more than 100, holds the batch until you set `google_tasks_confirm_archives` to the value its condition names. Trashes and purges that would delete as many, counted for each list and for the account, hold until you set `google_tasks_confirm_deletes` the same way.
- **Google turns requests away.** The run ends, keeps what it read, and goes on from there at the time Google gives. A Google project has 50,000 Tasks requests a day. Each run takes one request for each list, so for an account of 500 lists or more, [have the connector run less often](https://docs.marfa.so/use/set-how-often-a-connector-runs).
- **Access ended, or another account.** The connector reads and writes nothing and stops with exit code `4` until you sign in again with the account it started with. What you changed meanwhile then goes. Where Google ends the access early, such as when you remove it in your Google Account, each run fails for up to an hour before that, and what you change waits in the same way.
- **Read only.** Turn on `google_tasks_read_only` to send Google nothing. When you turn it off again, nothing you did in Marfa before that is sent.

## Known limits

These come from the Google Tasks API:

- **No time of day**, and no way to tell that Google's app shows one.
- **No repeat rule.** A task that repeats shows as one task, at its next date.
- **Two states**, open and completed.
- **No star**, and no date a task was made.
- **A subtask restored alone stays in Marfa's bin.** Where a subtask went to the bin with the task above it, restoring only the subtask in Google doesn't bring its row back. Restore the task above it, or restore the row in Marfa.
- **A completed subtask stays behind.** Google hides a task completed in its app, and leaves a hidden subtask where it is when its parent moves to another list or is deleted. It stays in Marfa too, in its old list. Where you move the parent to the bin in Marfa, its hidden subtasks are deleted with it.

The order of tasks isn't read. Google numbers a list's tasks by place, so one new task at the top would rewrite every other.

## Add it

1. Install the plugin: `marfa plugins install google-tasks`.
2. Assign it to a connector host: `marfa plugins assign google-tasks --host <host>`. The host mints the connector's key.
3. In your Google Cloud project, turn on the Google Tasks API, configure the OAuth consent screen, and create an OAuth client of the type **Web application**.
   - While the consent screen is in Testing, add your Google account as a test user. Google ends the sign-in after 7 days for an External app, so publish the app for a lasting one.
   - Add `<sign-in address>/connect/oauth/callback` as an authorized redirect URI. Google accepts only an HTTPS address on a domain name, not an IP address. `localhost` is the one exception.
4. Store the client: `marfa plugins settings google-tasks --set google_client_id=<client ID>`, then `marfa plugins secret google-tasks google_client_secret`.
5. Optionally, read everything first with writes off: `marfa plugins settings google-tasks --set google_tasks_read_only=true`.
6. Sign in, open the address it prints in a browser, and choose the account: `marfa plugins sign-in google-tasks --wait`.

Until you sign in, the connector stops with the condition `google:sign-in`.

## Read more

- Marfa's docs: [Give a plugin's connector access to your Google account](https://docs.marfa.so/use/connector-google-access).
- Google's reference: [Google Tasks API](https://developers.google.com/workspace/tasks/reference/rest).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
