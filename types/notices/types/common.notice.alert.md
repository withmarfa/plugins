**Use for:** something that went wrong: a failed job, a refused request or an error. An error is an alert; it has no kind of its own.

**Not for:** a question for the reader, which is a request; a result that needs nothing done, which is an update; a log line, which stays where it is made.

**Body:** `title` names what failed. `body` says what happened and what was tried. `url` links the failing run or page. Set `priority` by how soon someone must act. Repeats of one failure share a `source_id`, so they update this alert.
