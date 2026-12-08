**Use for:** asking for every notice at once. A notice is what reaches a person or their agents from a tool or an agent. Write each one as a kind, never as a plain notice: `common.notice.alert`, `.request` or `.update`. Write notices at tier `feed`; they expire 30 days after they are made.

**Not for:** a log, which stays where it is made; work someone wants done, which is a ticket or a `core.task`.

**Body:** `title` says what happened. `body` holds the detail. `origin` names the tool or agent. `url` is where it happened, `priority` how soon it matters, and `assignees` the person it needs. Give a notice a `source_id` naming what it is about, such as a job and its failing check, so a repeat updates the open one.

**Open:** a status other than `completed` or `canceled`, or none. A writer sets `not_started`. A reader sets `completed` once handled, or `canceled` when it no longer applies.
