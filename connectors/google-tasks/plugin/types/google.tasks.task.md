**Use for:** a task in Google Tasks. Something meant to stay in Marfa only is a `core.task`.

**Dates:** Google holds a day, never a time. `due_at` is a calendar date with `precision` `day`. A time set here stays in Marfa, and Google gets its day in the row's `timezone`. `deadline` is the day it must be done by. Google gives no repeat rule: only a repeating task's next date shows.

**Status:** Google has only open and done. `in_progress` stays open there and `canceled` is done there; both words stay in Marfa.

**Limits:** `title` holds 1,024 characters and `body` 8,192. A longer one is refused, never cut.

**Edges:** `in-collection` runs to its one list, and `child-of` to its parent, in the same list. Adding either moves the task.

**Deleting:** moving it to the bin deletes it and its subtasks in Google, and restoring it brings back the same ones. One with `assigned_from` is never deleted from Marfa.
