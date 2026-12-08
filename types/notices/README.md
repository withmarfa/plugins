# Notices

Notices lets what tools and agents tell you reach Marfa as notices. A notice is a task (`core.task`) that stays open until it is handled, and it sits in the feed for 30 days. It adds three kinds, grouped under `common.notice`:

| Type                    | Use it for                                                         |
| ----------------------- | ------------------------------------------------------------------ |
| `common.notice`         | Every notice, of any kind. Write one of the kinds below.           |
| `common.notice.alert`   | Something went wrong. An error is an alert.                        |
| `common.notice.request` | A decision or an answer is needed. It adds `options` and `answer`. |
| `common.notice.update`  | Something to read that asks nothing of the reader.                 |

A notice has a title, body, status, priority, `url` for where it happened and `assignees` for the person it needs. Notices adds `origin`, the tool or agent it came from. A notice is open while its status is not `completed` or `canceled`, an empty status included. A writer sets `not_started`; a reader sets `completed` once it is handled, or `canceled` when it no longer applies.

Write notices at tier `feed`. Give each a `source_id` that names what it is about, such as a job and its failing check, so a repeat updates the open notice instead of adding another. Logs are not notices: they stay where they are made.

Each type carries guidance that tells an agent when to use it and how to fill it in.

## Install

```sh
marfa plugins install notices
```
