# Todoist

Reads the tasks of one Todoist account into Marfa through the Sync API, and carries changes made to those tasks in Marfa back to Todoist.

## What it brings

| Kind   | Type           | Carries changes back |
| ------ | -------------- | -------------------- |
| `task` | `todoist.task` | Yes                  |

## Tags

A task's Todoist labels are its Marfa tags, in both directions. A tag added or removed in Marfa is added to or removed from the task's current labels one at a time, so a label someone gave the task in Todoist since is kept. Marfa refuses a few tags (`favorite`, `conflicted-copy`, a blank name, `.`, `..`, and names over 128 characters); a label with one of those names stays in Todoist and is left out of Marfa. The old `labels` field is no longer written: the next write of each task clears it, whatever you choose for `tags` in the mapping. With the default, `tags: marfa`, each label reaches Marfa as a tag, so nothing is lost. If you map `tags` to `none`, the old `labels` values are cleared and kept nowhere in Marfa: they stay in Todoist only. If you map `tags` to a field, the tags go to that field and `labels` is still cleared. A task you make in Marfa is made in Todoist with its tags as its labels, and a task you restore from the bin in Marfa is made again with the tags it holds.

## Add it

1. Install the plugin: `marfa plugins install todoist`.
2. Assign it to a connector host: `marfa plugins assign todoist --host <host>`. The host mints the connector's key.
3. Store your Todoist API token: `marfa plugins secret todoist todoist_api_token`.
4. To try it against a real account without writing back, set `marfa plugins settings todoist --set todoist_read_only=true`.
5. Optionally map the kind to your own type and tier: `marfa plugins mapping show todoist`, then `marfa plugins mapping set todoist <file>`.

## Read more

- Marfa's docs: [Todoist](https://docs.marfa.so/catalog/connectors/todoist), and [Give a connector its settings and secrets](https://docs.marfa.so/use/connector-settings).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
